import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const store = await import("../src/config/store.js");
const { prepareEgressHost, addApprovedEgressHost } = await import("../src/gateway/egress-hosts.js");
const { canResolveApproval } = await import("../src/gateway/approvals.ts");
const cp = await import("../src/gateway/control-plane-approvals.js");
const MEMBER = "U_EGRESS_MEMBER";
const TEAMMATE = "U_EGRESS_TEAMMATE";
const STRANGER = "U_EGRESS_STRANGER";
await store.setUser(MEMBER, { approved: true, isAdmin: false });
await store.setUser(TEAMMATE, { approved: true, isAdmin: false });
let sequence = 0;
const publicLookup = async () => [{ address: "8.8.8.8", family: 4 }];

async function fixture(patch = {}) {
  const channelId = `C_EGRESS_HOST_${++sequence}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `egress-host-${sequence}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, {
    channelId, access: "approved", allowBash: true, allowNetwork: true,
    managers: "admins", egressRawHosts: ["existing.example.com"], model: "preserved-model", ...patch,
  });
  return { channelId, slug: entry.slug, createdBy: MEMBER, principalTrusted: true, threadKey: "1700000000.000100" };
}

test("a non-admin worker can request and append an exact host while preserving channel settings", async () => {
  const ctx = await fixture();
  const prepared = await prepareEgressHost(ctx, "SSH.EXAMPLE.COM", { lookup: publicLookup });
  assert.deepEqual(prepared, { host: "ssh.example.com", alreadyAllowed: false });
  assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, ["existing.example.com"], "preparation never grants access");
  assert.equal(await addApprovedEgressHost(ctx, prepared.host, { lookup: publicLookup }), prepared.host);
  await addApprovedEgressHost(ctx, prepared.host, { lookup: publicLookup });
  const meta = await store.getChannelMeta(ctx.slug);
  assert.deepEqual(meta.egressRawHosts, ["existing.example.com", "ssh.example.com"]);
  assert.equal(meta.model, "preserved-model");
  assert.equal(meta.managers, "admins");
});

test("untrusted principals, unauthorized users, read mode and network-off cannot request or add hosts", async () => {
  for (const [patch, context] of [
    [{}, { createdBy: STRANGER }], [{}, { principalTrusted: false }],
    [{ allowBash: false }, {}], [{ allowNetwork: false }, {}],
  ]) {
    const ctx = { ...await fixture(patch), ...context };
    await assert.rejects(prepareEgressHost(ctx, "ssh.example.com", { lookup: publicLookup }), /write access|Network access is off/);
    await assert.rejects(addApprovedEgressHost(ctx, "ssh.example.com", { lookup: publicLookup }), /write access|Network access is off/);
    assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, ["existing.example.com"]);
  }
});

test("wildcards, URLs and ports are refused before DNS; private and mixed DNS answers never grant raw egress", async () => {
  const ctx = await fixture();
  const unexpectedLookup = async () => { assert.fail("invalid host must not reach DNS"); };
  for (const host of ["*.example.com", "https://ssh.example.com", "ssh.example.com:22", "sql.example.com:1433", "ssh.example.com/path"]) {
    await assert.rejects(prepareEgressHost(ctx, host, { lookup: unexpectedLookup }), /exact hostname/);
  }
  for (const host of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "fc00::1", "::ffff:127.0.0.1"]) {
    await assert.rejects(prepareEgressHost(ctx, host, { lookup: unexpectedLookup }), /which channels may not reach/);
  }
  for (const addresses of [
    [{ address: "192.168.1.5", family: 4 }],
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "169.254.169.254", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }],
  ]) {
    await assert.rejects(addApprovedEgressHost(ctx, "mixed.example.com", { lookup: async () => addresses }), /which channels may not reach/);
  }
  assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, ["existing.example.com"]);
});

test("concurrent approved hosts append atomically and retain both grants", async () => {
  const ctx = await fixture();
  await Promise.all([
    addApprovedEgressHost(ctx, "first.example.com", { lookup: publicLookup }),
    addApprovedEgressHost(ctx, "second.example.com", { lookup: publicLookup }),
  ]);
  const meta = await store.getChannelMeta(ctx.slug);
  assert.deepEqual(new Set(meta.egressRawHosts), new Set(["existing.example.com", "first.example.com", "second.example.com"]));
  assert.equal(meta.model, "preserved-model");
});

test("mode, network and requester-access changes during DNS resolution abort the approved append", async () => {
  for (const patch of [{ allowBash: false }, { allowNetwork: false }, { excludedUsers: [MEMBER] }]) {
    const ctx = await fixture();
    const lookup = async () => {
      await store.patchChannelMeta(ctx.slug, patch);
      return publicLookup();
    };
    await assert.rejects(addApprovedEgressHost(ctx, "stale.example.com", { lookup }), /no longer permits SSH egress|no longer has write access/);
    assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, ["existing.example.com"]);
  }
});

test("worker approval tier admits another authorized member without channel-management rights and rechecks write access", async () => {
  const ctx = await fixture();
  const entry = { channelId: ctx.channelId, slug: ctx.slug, authorId: MEMBER, requiredTier: "worker" };
  const teammate = await canResolveApproval(entry, TEAMMATE);
  assert.equal(teammate.allowed, true);
  assert.equal(teammate.clickerCanManage, false);
  assert.equal(teammate.meetsTier, true);
  assert.equal((await canResolveApproval(entry, STRANGER)).meetsTier, false);
  await store.patchChannelMeta(ctx.slug, { allowBash: false });
  assert.equal((await canResolveApproval(entry, TEAMMATE)).meetsTier, false);
});

test("durable worker executor revalidates the requester and approver before invoking the saved action", async () => {
  const ctx = await fixture();
  const action = cp.buildControlPlaneAction(ctx, { tool: "channel_hosts", args: { action: "allow_ssh", host: "ssh.example.com" }, tier: "worker" });
  const record = { id: "egress-worker-approval", status: "executing", channelId: ctx.channelId, slug: ctx.slug, authorId: MEMBER, decidedBy: TEAMMATE, action };
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return { ok: true, text: "Allowed" }; });
  try {
    assert.equal((await cp.executeControlPlaneApproval(record)).ok, true);
    assert.equal(calls.length, 1);
    assert.equal((await cp.executeControlPlaneApproval({ ...record, decidedBy: STRANGER })).ok, false);
    await store.patchChannelMeta(ctx.slug, { excludedUsers: [MEMBER] });
    assert.equal((await cp.executeControlPlaneApproval(record)).ok, false);
    assert.equal(calls.length, 1, "revoked principals never reach the invoker");
    await store.patchChannelMeta(ctx.slug, { excludedUsers: [], allowBash: false });
    assert.equal((await cp.executeControlPlaneApproval({ ...record, decidedBy: "admin UI" })).ok, false, "admin UI cannot revive a read-only request");
    assert.equal(calls.length, 1);
  } finally {
    cp.__resetControlPlaneApprovals();
  }
});


test("public IPv4 and IPv6 literals are approved without DNS and become raw tunnels", async () => {
  const ctx = await fixture();
  const { rawPassthroughFor } = await import("../src/gateway/egress/service.js");
  const { checkDestination } = await import("../src/gateway/egress/policy.js");
  const { assertValidEgressRawHosts, isValidRuleHost, assertValidSwapRuleFields } = await import("../src/gateway/egress/catalog-rules.js");
  const lookup = async () => assert.fail("IP literals must not require DNS");
  for (const host of ["8.8.8.8", "2001:4860:4860::8888"]) {
    const prepared = await prepareEgressHost(ctx, host, { lookup });
    assert.equal(prepared.host, host);
    assert.equal(prepared.alreadyAllowed, false);
    await addApprovedEgressHost(ctx, host, { lookup });
    const meta = await store.getChannelMeta(ctx.slug);
    const rawPassthrough = rawPassthroughFor(meta);
    assert.ok(rawPassthrough.some(rule => rule.host === host && rule.port === 22));
    const on = await checkDestination({ hostname: host, port: 22, mode: "on", rawPassthrough, lookup });
    assert.equal(on.ok, true);
    assert.equal(on.tunnel, true, "the proxy must bypass TLS for an approved SSH IP");
    const off = await checkDestination({ hostname: host, port: 22, mode: "off", rawPassthrough, lookup });
    assert.equal(off.ok, false);
    assert.equal(isValidRuleHost(host), false, "secret-host declarations remain DNS-only");
    assert.throws(() => assertValidSwapRuleFields({ hosts: [host] }));
  }
  assert.deepEqual(assertValidEgressRawHosts(["[2001:4860:4860::8888]", "8.8.8.8"]), ["2001:4860:4860::8888", "8.8.8.8"]);
  for (const host of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "fc00::1", "::1", "::ffff:127.0.0.1", "999.1.1.1", "2001:4860:4860::8888%eth0"]) {
    assert.throws(() => assertValidEgressRawHosts([host]), /not a raw destination/);
    assert.ok(!rawPassthroughFor({ egressRawHosts: [host] }).some(rule => rule.host === host));
  }
});

test("an admin-scoped Azure SQL destination opens only 1433 while network is on", async () => {
  const { rawPassthroughFor } = await import("../src/gateway/egress/service.js");
  const { checkDestination } = await import("../src/gateway/egress/policy.js");
  const { assertValidEgressRawHosts } = await import("../src/gateway/egress/catalog-rules.js");
  const hosts = assertValidEgressRawHosts(["SQL.Example.Com:1433"]);
  assert.deepEqual(hosts, ["sql.example.com:1433"]);
  const rawPassthrough = rawPassthroughFor({ egressRawHosts: hosts });
  assert.deepEqual(rawPassthrough, [
    { host: "github.com", port: 22 },
    { host: "sql.example.com", port: 1433 },
  ]);
  const destination = { hostname: "sql.example.com", port: 1433, rawPassthrough, lookup: publicLookup };
  assert.deepEqual((await checkDestination({ ...destination, mode: "on" })).tunnel, true);
  assert.equal((await checkDestination({ ...destination, mode: "off" })).ok, false);
  assert.equal((await checkDestination({ ...destination, port: 5432, mode: "on" })).tunnel, false);
  for (const invalid of ["*.database.windows.net:1433", "localhost:1433", "10.0.0.1:1433", "sql.example.com:0", "sql.example.com:65536", "sql.example.com:1.5"]) {
    assert.throws(() => assertValidEgressRawHosts([invalid]), /not a raw destination/);
    assert.deepEqual(rawPassthroughFor({ egressRawHosts: [invalid] }), [{ host: "github.com", port: 22 }]);
  }
});


test("scoped SQL grants preserve legacy hosts, IPv6 literals and pinned public-address checks", async () => {
  const { rawPassthroughFor } = await import("../src/gateway/egress/service.js");
  const { checkDestination } = await import("../src/gateway/egress/policy.js");
  const { assertValidEgressRawHosts } = await import("../src/gateway/egress/catalog-rules.js");
  const hosts = assertValidEgressRawHosts([
    "SSH.EXAMPLE.COM.", "[2001:4860:4860::8888]:1433", "SQL.Example.Com.:1433", "sql.example.com:1433",
  ]);
  assert.deepEqual(hosts, ["ssh.example.com", "[2001:4860:4860::8888]:1433", "sql.example.com:1433"]);
  const rawPassthrough = rawPassthroughFor({ egressRawHosts: hosts });
  assert.deepEqual(rawPassthrough.filter(rule => rule.host === "ssh.example.com").map(rule => rule.port), [22, 5432, 6543]);
  assert.deepEqual(rawPassthrough.filter(rule => rule.host === "2001:4860:4860::8888"), [{ host: "2001:4860:4860::8888", port: 1433 }]);
  const ipv6 = await checkDestination({ hostname: "2001:4860:4860::8888", port: 1433, mode: "on", rawPassthrough,
    lookup: async () => assert.fail("literal IP must not use DNS") });
  assert.equal(ipv6.tunnel, true);
  const destination = { hostname: "sql.example.com", port: 1433, mode: "on", rawPassthrough };
  const allowed = await checkDestination({ ...destination, lookup: publicLookup });
  assert.equal(allowed.address, "8.8.8.8", "upstream dials the policy's pinned address");
  for (const addresses of [
    [{ address: "10.0.0.1", family: 4 }],
    [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }],
  ]) {
    assert.equal((await checkDestination({ ...destination, lookup: async () => addresses })).category, "blocked-address");
  }
  assert.equal((await checkDestination({ ...destination, hostname: "other.example.com", lookup: publicLookup })).tunnel, false);
  const ctx = await fixture({ egressRawHosts: hosts });
  await addApprovedEgressHost(ctx, "new-ssh.example.com", { lookup: publicLookup });
  assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, [...hosts, "new-ssh.example.com"]);
});


test("custom SSH ports are exact, survive existing legacy grants and retain destination protections", async () => {
  const { rawPassthroughFor } = await import("../src/gateway/egress/service.js");
  const { checkDestination } = await import("../src/gateway/egress/policy.js");
  const ctx = await fixture({ egressRawHosts: ["ssh.example.com"] });
  const prepared = await prepareEgressHost(ctx, "SSH.EXAMPLE.COM", { port: 32921, lookup: publicLookup });
  assert.deepEqual(prepared, { host: "ssh.example.com", port: 32921, alreadyAllowed: false });
  assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressRawHosts, ["ssh.example.com"]);
  assert.equal(await addApprovedEgressHost(ctx, prepared.host, { port: prepared.port, lookup: publicLookup }), "ssh.example.com:32921");
  assert.equal((await prepareEgressHost(ctx, prepared.host, { port: 32921, lookup: publicLookup })).alreadyAllowed, true);
  const fresh = await fixture({ egressRawHosts: [] });
  for (const host of ["ssh.example.com", "2001:4860:4860::8888"]) {
    await addApprovedEgressHost(fresh, host, { port: 32921, lookup: publicLookup });
    const rawPassthrough = rawPassthroughFor(await store.getChannelMeta(fresh.slug));
    assert.deepEqual(rawPassthrough.filter(rule => rule.host === host), [{ host, port: 32921 }]);
    const input = { hostname: host, port: 32921, mode: "on", rawPassthrough, lookup: publicLookup };
    assert.equal((await checkDestination(input)).tunnel, true);
    for (const port of [22, 5432, 6543, 32922]) assert.equal((await checkDestination({ ...input, port })).tunnel, false);
    assert.equal((await checkDestination({ ...input, mode: "off" })).ok, false);
    assert.equal((await checkDestination({ ...input, hostname: "other.example.com" })).tunnel, false);
  }
  assert.deepEqual((await store.getChannelMeta(fresh.slug)).egressRawHosts, ["ssh.example.com:32921", "[2001:4860:4860::8888]:32921"]);
  for (const port of [0, -1, 65536, 1.5, "32921", null]) {
    await assert.rejects(prepareEgressHost(fresh, "ssh.example.com", { port, lookup: async () => assert.fail("invalid port must not reach DNS") }), /integer TCP port/);
  }
  await assert.rejects(addApprovedEgressHost(fresh, "private.example.com", { port: 32921,
    lookup: async () => [{ address: "10.0.0.1", family: 4 }] }), /which channels may not reach/);
});

// ── channel_hosts through the gateway server a turn uses (src/mcp/tools/egress-hosts.js) ─────
const ADMIN = "U_EGRESS_ADMIN";
await store.setUser(ADMIN, { approved: true, isAdmin: true });
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
const { retiredCall, retiredTool } = await import("../src/mcp/tool-names.ts");
const textOf = (result) => (result.content || []).map((part) => part.text || "").join("\n");

async function hostsTurn(ctx, approvals, engine = "claude") {
  const daemon = createDirectDaemonIpc({ approval: async (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: `hosts-${approvals.length}` }; } });
  const server = createGatewayMcpServer(ctxFromClaims({ channelId: ctx.channelId, slug: ctx.slug, authorId: ctx.createdBy, threadKey: ctx.threadKey, engine, principalTrusted: true, origin: "slack_foreground", toolset: "full" }, { daemon }));
  const client = new Client({ name: "channel-hosts", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { call: async (args) => textOf(await client.callTool({ name: "channel_hosts", arguments: args })), close: async () => { await client.close(); await server.close(); } };
}
// What the daemon does on a click (server.js): the saved call, run as its requester.
const invokeSaved = async ({ tool, args, channelId, slug, authorId, threadKey, approvedBy }) => {
  const ctx = ctxFromClaims({ channelId, slug, authorId, threadKey, approvedBy, origin: "approval", principalTrusted: true, toolset: "full" }, { daemon: createDirectDaemonIpc({}) });
  return createGatewayMcpServer(ctx).invokeApproved(tool, args);
};
const clickSaved = (body, decidedBy, action = body.durableAction) => cp.executeControlPlaneApproval({ id: `hosts-click-${++sequence}`, status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy, action });

for (const engine of ["claude", "codex"]) {
  test(`${engine}: channel_hosts saves the canonical destination with its action; a private one waits for an organization admin's click`, async () => {
    const ctx = await fixture({ egressRawHosts: [], egressPrivateHosts: [] });
    const approvals = [];
    const turn = await hostsTurn(ctx, approvals, engine);
    try {
      // Another action's field is refused in words before any card.
      assert.match(await turn.call({ action: "allow_ssh", host: "8.8.8.8", address: "10.0.0.5" }), /`address` is not an argument of this action/);
      assert.match(await turn.call({ action: "allow_private", host: "10.0.0.5" }), /`port`/);
      assert.equal(approvals.length, 0);
      assert.match(await turn.call({ action: "allow_ssh", host: "[2001:4860:4860::8888]", port: 2222 }), /`channel_hosts` with action `allow_ssh` is awaiting approval/);
      assert.match(await turn.call({ action: "allow_private", host: "LOCALHOST", port: 5432 }), /`channel_hosts` with action `allow_private` is awaiting approval/);
    } finally { await turn.close(); }
    assert.equal(approvals.length, 2);
    const [ssh, privateHost] = approvals;
    assert.deepEqual([ssh.toolName, ssh.requiredTier, ssh.durableAction.tool, ssh.durableAction.args],
      ["channel_hosts", "worker", "channel_hosts", { action: "allow_ssh", host: "2001:4860:4860::8888", port: 2222 }], "the canonical host and the exact port are saved");
    assert.match(ssh.toolInput.details, /TCP port 2222 only/);
    assert.deepEqual([privateHost.toolName, privateHost.requiredTier, privateHost.durableAction.requesterTier, privateHost.durableAction.args],
      ["channel_hosts", "admin", "worker", { action: "allow_private", host: "host.channelgate.internal", port: 5432, address: "127.0.0.1" }], "the loopback name and the pinned address are filled in by the gateway");
    assert.match(privateHost.toolInput.details, /host\.channelgate\.internal:5432, pinned to 127\.0\.0\.1\? Only an organization admin can approve/);
    const meta = await store.getChannelMeta(ctx.slug);
    assert.deepEqual([meta.egressRawHosts, meta.egressPrivateHosts], [[], []], "nothing is allowed before a click");

    cp.setControlPlaneInvoker(invokeSaved);
    try {
      // A member's click does not decide a private destination; an admin's does.
      assert.equal((await clickSaved(privateHost, TEAMMATE)).ok, false);
      const appliedPrivate = await clickSaved(privateHost, ADMIN);
      assert.equal(appliedPrivate.ok, true, appliedPrivate.error);
      const appliedSsh = await clickSaved(ssh, TEAMMATE);
      assert.equal(appliedSsh.ok, true, appliedSsh.error);
    } finally { cp.__resetControlPlaneApprovals(); }
    const after = await store.getChannelMeta(ctx.slug);
    assert.deepEqual(after.egressRawHosts, ["[2001:4860:4860::8888]:2222"]);
    assert.equal(after.egressPrivateHosts.length, 1);
    assert.match(after.egressPrivateHosts[0], /^host\.channelgate\.internal:5432@127\.0\.0\.1$/);

    // Allowed already: no card, and removing a private destination is automatic.
    const again = await hostsTurn(ctx, approvals, engine);
    try {
      assert.match(await again.call({ action: "allow_ssh", host: "2001:4860:4860::8888", port: 2222 }), /is allowed in this channel's egress list/);
      assert.match(await again.call({ action: "revoke_private", host: "host.channelgate.internal" }), /Removed/);
    } finally { await again.close(); }
    assert.equal(approvals.length, 2, "no further card");
    assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressPrivateHosts, []);
  });
}

test("a card saved under an older egress tool name is refused at the click, and translates to the new call without reading the conversation", async () => {
  const ctx = await fixture({ egressPrivateHosts: [] });
  const old = { host: "host.channelgate.internal", port: 5432, address: "127.0.0.1" };
  const action = cp.buildControlPlaneAction(ctx, { tool: "allow_channel_private_host", args: old, tier: "admin", requesterTier: "worker" });
  const calls = [];
  cp.setControlPlaneInvoker(async (call) => { calls.push(call); return invokeSaved(call); });
  try {
    const refused = await clickSaved({ durableAction: action }, ADMIN);
    assert.equal(refused.ok, false);
    assert.match(refused.error, /saved under `allow_channel_private_host`, which became `channel_hosts`/);
    assert.equal(calls.length, 0);
    // The three card-posting names keep no "close" mark: their saved call translates statically.
    for (const name of ["allow_channel_ssh_host", "allow_channel_private_host", "grant_channel_ssh"]) assert.equal(retiredTool(name)?.savedCard, undefined, name);
    const translated = retiredCall("allow_channel_private_host", old);
    assert.deepEqual(translated, { tool: "channel_hosts", args: { ...old, action: "allow_private" } });
    const applied = await clickSaved({ durableAction: { ...action, tool: translated.tool, args: translated.args } }, ADMIN);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual((await store.getChannelMeta(ctx.slug)).egressPrivateHosts, ["host.channelgate.internal:5432@127.0.0.1"]);
  } finally { cp.__resetControlPlaneApprovals(); }
});
