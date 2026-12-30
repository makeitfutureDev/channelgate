// One run, two harnesses, ONE set of MCP servers.
//
// Claude Code (and Qwen) read the set as a JSON file (src/gateway/mcp.js); Codex has no such input
// and reads it as `-c mcp_servers.*` overrides (src/engines/codex.js). Both serializers consume the
// same plan (src/gateway/mcp-plan.ts); this file is the proof that they agree: for a matrix of
// representative runs it asserts that both harnesses are handed the same server NAMES over an
// equivalent TRANSPORT, and that every relayed name is one the daemon registered.
//
// INTENTIONAL DIFFERENCES between the two forms. Each is a property of the harness's input format,
// not of the decision "which servers", and none of them changes a name or a transport kind:
//   1. Order. The JSON lists the built-in servers first; Codex's argv states the optional
//      (catalog, plugin, managed) servers before them. Neither harness gives order a meaning.
//   2. Where the signed run capability rides. Claude: the entry's env in the 0600 config file.
//      Codex: never argv — a secret-env-bridge in front of the same script reads it from the 0600
//      bundle. So a Codex command line starts with the bridge and names the bundle; the script that
//      finally runs, and the argument it is given, are compared here.
//   3. A remote the harness dials itself (Make on a host turn). Claude: the header is in the 0600
//      config file. Codex: a per-run `http_headers_helper` reads it from the bundle. Same URL, same
//      header name; the value is in neither argv nor this comparison.
//   4. Codex-only keys with no JSON counterpart: `startup_timeout_sec`, `tool_timeout_sec` (1200 s
//      on both Composio identities), `default_tools_approval_mode` on the gateway entry, and
//      `CG_ENGINE` on bridged entries. The host gateway entry's `CG_PORT`/`CG_APPROVAL_SECRET` are
//      in Claude's file and come from the child environment for Codex.
//   5. The catalog. Admin-selected servers are stored per harness (a different key and a different
//      catalog for each: the operator's own Claude Code or Codex configuration), so the SAME server
//      has to be selected for each harness. The matrix selects one equally named server for both.
//   6. Clean. Claude gets an empty server map; Codex gets no `mcp_servers.*` override at all.
//   7. An untrusted principal's personal identity is withheld upstream (run-integrations.js); the
//      JSON builder re-checks `principalTrusted`, the argv builder has no such input.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const {
  PARITY_CASES, PARITY_SECRETS, buildClaudeForm, buildCodexForm, codexMcpTables, describeClaude, describeCodex,
  parityRunInputs, parityTarget, registeredRelays, releaseParityForms,
} = await import("./fixtures/mcp-parity.js");
const { planMcpServers } = await import("../src/gateway/mcp-plan.ts");

async function formsFor(c, overrides = {}) {
  const target = parityTarget(c.runtime);
  const inputs = await parityRunInputs(c, overrides);
  const claude = await buildClaudeForm(c, inputs, target);
  const codex = await buildCodexForm(c, inputs, target);
  return { inputs, claude, codex };
}

const relayNames = (described) => Object.keys(described).filter((name) => described[name].kind === "relay");

for (const runtime of ["container", "host"]) {
  test(`personal managed Gmail uses only a daemon reference in both harnesses — ${runtime}`, async () => {
    const c = PARITY_CASES.find(item => item.runtime === runtime && item.name.endsWith("nothing configured"));
    assert.ok(c);
    const id = "12345678-1234-1234-1234-123456789abc", name = `my-gmail-${id}`;
    const ref = { id, ownerId: "U_PARITY", provider: "gmail" };
    const { claude, codex } = await formsFor(c, { customMcps: { [name]: { url: "https://gmailmcp.googleapis.com/mcp/v1", managedConnection: ref } } });
    try {
      assert.deepEqual(describeCodex(codex), describeClaude(claude.servers));
      assert.equal(describeClaude(claude.servers)[name].kind, "relay");
      assert.ok(!JSON.stringify(claude.servers).includes("managedConnection"));
      assert.ok(!JSON.stringify(codex.args).includes("managedConnection"));
      assert.deepEqual(registeredRelays(claude, [name]), [name]);
      assert.deepEqual(registeredRelays(codex, [name]), [name]);
    } finally { releaseParityForms(claude, codex); }
  });
}

for (const c of PARITY_CASES) {
  test(`both harnesses receive the same MCP servers — ${c.name}`, async () => {
    const { claude, codex } = await formsFor(c);
    try {
      const claudeSet = describeClaude(claude.servers);
      const codexSet = describeCodex(codex);
      assert.deepEqual(Object.keys(codexSet).sort(), Object.keys(claudeSet).sort(), "the same server names");
      assert.deepEqual(codexSet, claudeSet, "each over an equivalent transport");

      // A relayed entry is only as good as the daemon's registration behind it, and each harness
      // holds its OWN capability: every relayed name must be registered under both.
      const relayed = relayNames(claudeSet);
      assert.deepEqual(registeredRelays(claude, relayed), relayed);
      assert.deepEqual(registeredRelays(codex, relayed), relayed);

      // What the case is expected to carry, so a matrix that silently went empty cannot pass.
      const names = Object.keys(claudeSet);
      const expected = c.lean ? [] : [
        "gateway",
        ...(c.userToken && c.trusted ? ["composio-user"] : []),
        ...(c.channelToken && !c.dm ? ["composio-agent"] : []),
        ...(c.make ? ["make-toolbox"] : []),
        ...(c.custom ? ["custom-linear"] : []),
        ...(c.catalog ? ["echo"] : []),
        ...(c.plugin ? ["plugin_demo_search"] : []),
      ];
      assert.deepEqual(names.sort(), expected.sort());
      if (c.lean) return;

      // Transport by server kind. Composio and a custom MCP are relayed on EVERY runtime (or, in
      // SDK mode, served by the daemon's session service); Make is relayed in a container and
      // dialled by the harness on a host turn; catalog and plugin servers are the harness's own.
      const composioKind = c.sdk ? "composio-sdk" : "relay";
      if (claudeSet["composio-user"]) assert.equal(claudeSet["composio-user"].kind, composioKind);
      if (claudeSet["composio-agent"]) assert.equal(claudeSet["composio-agent"].kind, composioKind);
      if (c.make) assert.equal(claudeSet["make-toolbox"].kind, c.runtime === "container" ? "relay" : "http");
      if (c.custom) assert.equal(claudeSet["custom-linear"].kind, "relay");
      if (c.catalog) assert.equal(claudeSet.echo.kind, "stdio");
      if (c.plugin) assert.equal(claudeSet.plugin_demo_search.kind, "http");

      // No credential in Codex's argv on any runtime, none in a container's config file, and on a
      // host turn only the one the harness has to send itself (difference 3).
      const argv = codex.args.join("\n");
      for (const secret of Object.values(PARITY_SECRETS)) assert.ok(!argv.includes(secret), "no credential in argv");
      const inFile = c.runtime === "host" && c.make ? [PARITY_SECRETS.makeKey] : [];
      for (const secret of Object.values(PARITY_SECRETS)) {
        assert.equal(claude.json.includes(secret), inFile.includes(secret), "credentials in the config file only where the harness dials");
      }
      assert.ok(!argv.includes(codex.runtime.gatewayCapability), "the signed capability never rides argv");
    } finally {
      releaseParityForms(claude, codex);
    }
  });
}

test("the two Composio identities stay distinct in both forms", async () => {
  const c = PARITY_CASES.find((entry) => entry.name === "container: both Composio tokens");
  const { claude, codex } = await formsFor(c);
  try {
    const { lookupRemoteMcp } = await import("../src/mcp/remote-mcp-registry.js");
    for (const form of [claude, codex]) {
      assert.equal(lookupRemoteMcp(form.jti, "composio-user").headers["x-consumer-api-key"], PARITY_SECRETS.userToken);
      assert.equal(lookupRemoteMcp(form.jti, "composio-agent").headers["x-consumer-api-key"], PARITY_SECRETS.channelToken);
    }
    assert.equal(describeCodex(codex)["composio-user"].server, "composio-user");
    assert.equal(describeCodex(codex)["composio-agent"].server, "composio-agent");
    // Difference 4: the long Composio tool window is a Codex key.
    const tables = codexMcpTables(codex.args);
    assert.equal(tables["composio-user"].tool_timeout_sec, 1200);
    assert.equal(tables["composio-agent"].tool_timeout_sec, 1200);
  } finally {
    releaseParityForms(claude, codex);
  }
});

// A remote the relay cannot carry is dropped from BOTH forms and reported once, never left as an
// entry the daemon's socket would refuse.
test("a remote the relay refuses is absent from both forms", async () => {
  const container = PARITY_CASES.find((entry) => entry.name === "container: nothing configured");
  const plainHttpMake = { makeToolboxUrl: "http://eu1.make.com/mcp/server/parity", makeToolboxKey: PARITY_SECRETS.makeKey };
  {
    const { claude, codex } = await formsFor(container, plainHttpMake);
    try {
      assert.deepEqual(Object.keys(describeClaude(claude.servers)), ["gateway"]);
      assert.deepEqual(Object.keys(describeCodex(codex)), ["gateway"]);
      assert.deepEqual(claude.runtime.rejectedMcps.map((entry) => entry.name), ["make-toolbox"]);
      assert.deepEqual(codex.runtime.rejectedMcps.map((entry) => entry.name), ["make-toolbox"]);
    } finally {
      releaseParityForms(claude, codex);
    }
  }
  // A custom MCP record that does not pass the store's own validation never reaches a run through
  // resolveCustomMcpsForRun; handed to the builders directly it is in neither form. Before the
  // shared plan, Codex's builder validated only the URL and emitted a relayed `custom-bad` entry
  // that the daemon had not registered.
  const invalidCustom = { customMcps: { "custom-bad": { url: "https://remote.example/mcp", token: "x", authType: "bearer" } } };
  for (const runtime of ["container", "host"]) {
    const { claude, codex } = await formsFor({ ...container, runtime }, invalidCustom);
    try {
      assert.deepEqual(Object.keys(describeClaude(claude.servers)), ["gateway"], runtime);
      assert.deepEqual(Object.keys(describeCodex(codex)), ["gateway"], runtime);
    } finally {
      releaseParityForms(claude, codex);
    }
  }
});

test("the plan names each server once, with the transport both serializers emit", async () => {
  const c = PARITY_CASES.find((entry) => entry.name === "host: everything");
  const inputs = await parityRunInputs(c);
  const kinds = (isolated) => Object.fromEntries(planMcpServers({ ...inputs, isolated }).entries.map((entry) => [entry.name, entry.kind]));
  assert.deepEqual(kinds(true), { gateway: "gateway", "composio-user": "relay", "composio-agent": "relay", "make-toolbox": "relay", "custom-linear": "relay" });
  assert.deepEqual(kinds(false), { gateway: "gateway", "composio-user": "relay", "composio-agent": "relay", "make-toolbox": "http", "custom-linear": "relay" });
  // Clean: nothing at all, the gateway server included.
  assert.deepEqual(planMcpServers({ ...inputs, clean: true, isolated: true }), { entries: [], relayed: {}, rejected: [] });
  // No personal identity for a principal the run did not authenticate, even if a token is passed.
  assert.ok(!planMcpServers({ ...inputs, principalTrusted: false, isolated: true }).entries.some((entry) => entry.name === "composio-user"));
  // The header a self-dialled remote sends is described by reference for the argv form.
  const make = planMcpServers({ ...inputs, isolated: false }).entries.find((entry) => entry.name === "make-toolbox");
  assert.deepEqual(make.credential, { secretName: "makeToolboxKey", headerName: "Authorization", prefix: "Bearer " });
});
