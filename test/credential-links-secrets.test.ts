// Public file links and environment secrets are types of the credential tools (0.7.3,
// src/mcp/tools/credentials.ts), with `change_credential` for a secret's hidden/readable choice and
// its approved servers. What this file holds down, beside the per-type behaviour that
// test/secrets-tool.test.js and test/file-sharing-tools.test.js keep:
//   • the eight older tool names are aliases that reach the same handler with the same arguments
//   • the gate decides each type exactly as the old tool's own entry did: a share link's card is
//     answered inline, an upload link and every listing or revocation posts none, a secret's write
//     is authorized by its scope and never cards, readable and a server approval card at their tier
//   • a secret's `value` is never on a saved approval row (SECRET_ARGS strips it should a card ever
//     be added), never in an answer, an audit event, a progress line or a permission card
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string): Promise<any> => import(name);
const { buildControlPlane, gateEntryFor, gateAuthz, gateCardTier, createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, DAEMON_IPC_KINDS } = await load("../src/mcp/gateway-server.js");
const { buildControlPlaneAction, splitControlPlaneSecrets, secretArgNames } = await load("../src/gateway/control-plane-approvals.js");
const { toolTarget } = await load("../src/engines/stream.js");
const store = await load("../src/config/store.js");
const { getDb } = await load("../src/db/index.js");
const { retiredCall, retiredTool } = await import("../src/mcp/tool-names.ts");
const { GATE_CONTEXTS, gatePlaneFor, readGateBase } = await import("./fixtures/gate-decision-matrix.ts");

type Args = Record<string, unknown>;
const VALUE = "sk_live_never-anywhere-0123456789abcdef";
const SCOPES = [undefined, "personal", "my", "organization", "org"];

test("the eight older names stand for the credential tools' calls with the same arguments", async () => {
  const cases: [string, Args, string, Args][] = [
    ["create_public_file_link", { path: "r.pdf", purpose: "share", minutes: 60 }, "add_credential", { type: "public_link", path: "r.pdf", purpose: "share", minutes: 60 }],
    ["list_public_file_links", {}, "list_credentials", { type: "public_link" }],
    ["revoke_public_file_link", { id: "abc" }, "remove_credential", { type: "public_link", id: "abc" }],
    ["list_secrets", { scope: "all" }, "list_credentials", { type: "secret", scope: "all" }],
    ["set_secret", { name: "K", value: VALUE, scope: "personal", hosts: ["api.example.com"] }, "add_credential", { type: "secret", name: "K", value: VALUE, scope: "personal", hosts: ["api.example.com"] }],
    ["remove_secret", { name: "K", scope: "org" }, "remove_credential", { type: "secret", name: "K", scope: "org" }],
    ["set_secret_mode", { name: "K", mode: "readable", scope: "conversation" }, "change_credential", { type: "secret", name: "K", mode: "readable", scope: "conversation" }],
    ["allow_secret_host", { name: "K", host: "api.example.com", scope: "organization" }, "change_credential", { type: "secret", name: "K", allow_host: "api.example.com", scope: "organization" }],
  ];
  for (const [old, args, tool, mapped] of cases) {
    assert.equal(retiredTool(old)?.tool, tool, old);
    const resolved = retiredCall(old, args)!;
    assert.equal(resolved.tool, tool, old);
    assert.deepEqual(resolved.args, mapped, old);
  }
});

test("the gate decides each type as the old tool's entry did, in every kind of conversation", async () => {
  const base = readGateBase();
  // The three that were never gated have no frozen decision, and still post nothing.
  for (const old of ["list_public_file_links", "revoke_public_file_link", "list_secrets"]) assert.ok(!base.some((row: any) => row.tool === old), `${old} had no gate decision`);
  for (const context of GATE_CONTEXTS) {
    const plane = await gatePlaneFor(context);
    const at = (tool: string, args: Args) => gateEntryFor(plane.get(tool), args);
    assert.equal(plane.has("list_credentials"), false, `${context.name}: listing links and secrets is not gated`);
    const revoke = { type: "public_link", id: "x" };
    assert.equal(gateAuthz(at("remove_credential", revoke), revoke), "any");
    assert.equal(await at("remove_credential", revoke).details(revoke), null, `${context.name}: revoking a link posts no card`);

    // A share link cards INLINE (the model needs the URL in the same turn); an upload link does not card.
    const share = { type: "public_link", path: "work/r.pdf", purpose: "share", minutes: 120 };
    const upload = { ...share, purpose: "upload" };
    assert.equal(at("add_credential", share).inline, true, `${context.name}: the share card is answered inline`);
    assert.equal(at("add_credential", share).durablePrepare, undefined, `${context.name}: nothing is saved for a later click`);
    assert.match(await at("add_credential", share).details(share), /Publish `work\/r\.pdf` at a PUBLIC download URL for 2 hours/);
    assert.equal(await at("add_credential", upload).details(upload), null, `${context.name}: an upload link posts no card`);
    assert.equal(gateAuthz(at("add_credential", share), share), "any");

    // A secret's write and removal: the scope decides who may, and no card is ever posted.
    for (const scope of SCOPES) {
      const write = { type: "secret", name: "K", value: VALUE, ...(scope ? { scope } : {}) };
      const tier = scope === "organization" || scope === "org" ? "admin" : "any";
      for (const tool of ["add_credential", "remove_credential"]) {
        const entry = at(tool, write);
        assert.equal(gateAuthz(entry, write), tier, `${context.name}: ${tool} ${scope}`);
        assert.equal(await entry.details(write), null, `${context.name}: ${tool} ${scope} posts no card`);
        assert.equal(entry.inline, undefined);
        assert.equal(entry.durablePrepare, undefined);
      }
    }
    // Readable and an approved server card at the scope's tier; hiding is automatic.
    const readable = { type: "secret", name: "K", mode: "readable", scope: "personal" };
    assert.match(await at("change_credential", readable).details(readable), /READABLE/);
    assert.equal(gateCardTier(at("change_credential", readable), readable), "owner");
    const hide = { type: "secret", name: "K", mode: "hidden" };
    assert.equal(await at("change_credential", hide).details(hide), null);
    const host = { type: "secret", name: "K", allow_host: "api.example.com", scope: "organization" };
    assert.match(await at("change_credential", host).details(host), /to be sent to api\.example\.com/);
    assert.equal(gateCardTier(at("change_credential", host), host), "admin");
    // Each scope reads as plain English on the card: never "the this conversation's" or "the YOUR".
    const cards = [];
    for (const scope of ["personal", "conversation", "organization"]) {
      for (const change of [{ mode: "readable" }, { allow_host: "api.example.com" }]) {
        const args = { type: "secret", name: "K", scope, ...change };
        cards.push(String(await at("change_credential", args).details(args)));
      }
    }
    for (const card of cards) assert.doesNotMatch(card, /\bthe (this|YOUR)\b/, card);
    assert.ok(cards.some((card) => card.startsWith("Make this conversation's secret")), cards.join(" | "));
    assert.ok(cards.some((card) => card.startsWith("Allow the ORGANIZATION-WIDE secret")), cards.join(" | "));
  }
});

test("a secret's value is stripped from a saved approval row, should its gate ever card", () => {
  const ctx = { channelId: "C_X", slug: "x", createdBy: "U_X", threadKey: "1.2" };
  assert.deepEqual(secretArgNames("add_credential", { type: "secret" }), ["value"]);
  for (const type of ["public_link", "api_token", "skill_token", "ssh_key"]) assert.deepEqual(secretArgNames("add_credential", { type }), [], type);
  const { action, secrets } = splitControlPlaneSecrets(buildControlPlaneAction(ctx, { tool: "add_credential", args: { type: "secret", name: "K", value: VALUE, scope: "personal" }, tier: "owner" }));
  assert.deepEqual(action.args, { type: "secret", name: "K", scope: "personal" });
  assert.deepEqual(action.secretArgNames, ["value"]);
  assert.deepEqual(secrets, { value: VALUE });
  assert.ok(!JSON.stringify(action).includes(VALUE), "the row the database would keep holds no value");
});

test("a secret's value is in no answer, audit event, approval request, progress line or permission card", async () => {
  const actor = "U_LS_DEV", channel = "C_LS";
  await store.setUser(actor, { name: "Dev", approved: true });
  const entry = await store.upsertChannelEntry(channel, { name: "links-secrets", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: channel, type: "channel", isDM: false, mode: "worker", platform: "slack" });
  const reached: { kind: string; body: unknown }[] = [];
  const handlers = Object.fromEntries((DAEMON_IPC_KINDS as string[]).map((kind) => [kind, (body: unknown) => {
    reached.push({ kind, body });
    return kind === "approval" ? { allow: true } : { ok: true };
  }]));
  const ctx = ctxFromClaims({ channelId: channel, slug: entry.slug, authorId: actor, threadKey: "1700000000.000777", engine: "claude", principalTrusted: true, toolset: "full" },
    { daemon: createDirectDaemonIpc(handlers) });
  const server = createGatewayMcpServer(ctx), client = new Client({ name: "links-secrets", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  try {
    const text = (result: any) => result.content.map((part: any) => part.text || "").join("\n");
    const saved = text(await client.callTool({ name: "add_credential", arguments: { type: "secret", name: "LS_KEY", value: VALUE } }));
    assert.match(saved, /Saved your personal secret `LS_KEY`/);
    // The older name is refused with the call to use now, and saves nothing.
    const again = text(await client.callTool({ name: "set_secret", arguments: { name: "LS_KEY2", value: VALUE } }));
    assert.match(again, /^`set_secret` is not a gateway tool any more .* Call `add_credential` with type `secret`\./);
    const listed = text(await client.callTool({ name: "list_credentials", arguments: { type: "secret", scope: "personal" } }));
    assert.match(listed, /`LS_KEY`/);
    for (const answer of [saved, again, listed]) assert.ok(!answer.includes(VALUE), "never in an answer");
    assert.equal(reached.filter((call) => call.kind === "approval").length, 0, "a secret's write asks for no approval");
    // The permission card's copy masks the value; the call itself keeps it.
    const prompt = JSON.parse(text(await client.callTool({ name: "permission_prompt", arguments: { tool_name: "mcp__gateway__add_credential", input: { type: "secret", name: "LS_KEY", value: VALUE } } })));
    const card = reached.find((call) => call.kind === "approval") as { body: { toolInput: Args } };
    assert.deepEqual(card.body.toolInput, { type: "secret", name: "LS_KEY", value: "(redacted)" });
    assert.equal(prompt.updatedInput.value, VALUE);
  } finally {
    await client.close(); await server.close();
  }
  assert.ok(!JSON.stringify(reached).includes(VALUE), "no daemon call carried the value");
  for (const row of getDb().prepare("SELECT * FROM approval_requests").all()) assert.ok(!JSON.stringify(row).includes(VALUE), "never on an approval row");
  for (const row of getDb().prepare("SELECT * FROM events").all()) assert.ok(!JSON.stringify(row).includes(VALUE), "never in an audit event");
  // A progress line names the type and the secret, never the value.
  const line = toolTarget("mcp__gateway__add_credential", { type: "secret", name: "LS_KEY", value: VALUE });
  assert.match(String(line), /secret/);
  assert.ok(!String(line).includes(VALUE));
});

test("a credential call that could never apply is refused in words before the gate posts any card", async () => {
  const actor = "U_LS_PRE", channel = "C_LS_PRE";
  await store.setUser(actor, { name: "Pre", approved: true });
  const entry = await store.upsertChannelEntry(channel, { name: "links-secrets-pre", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { channelId: channel, type: "channel", isDM: false, mode: "worker", platform: "slack" });
  const reached: string[] = [];
  const handlers = Object.fromEntries((DAEMON_IPC_KINDS as string[]).map((kind) => [kind, () => {
    reached.push(kind);
    return kind === "approval" ? { allow: false } : { ok: true };
  }]));
  const ctx = ctxFromClaims({ channelId: channel, slug: entry.slug, authorId: actor, threadKey: "1700000000.000888", engine: "claude", principalTrusted: true, toolset: "full" },
    { daemon: createDirectDaemonIpc(handlers) });
  const server = createGatewayMcpServer(ctx), client = new Client({ name: "links-secrets-pre", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  const text = (result: any) => result.content.map((part: any) => part.text || "").join("\n");
  try {
    const refusals: [string, Args, RegExp][] = [
      ["add_credential", { type: "public_link", purpose: "share" }, /`add_credential` with type `public_link`: `path`/],
      ["add_credential", { type: "public_link", purpose: "share", path: "x.pdf", name: "foo" }, /`name` is not an argument of this type/],
      ["add_credential", { type: "secret", name: "K", value: VALUE, path: "x.pdf" }, /`path` is not an argument of this type/],
    ];
    for (const [tool, args, expected] of refusals) {
      reached.length = 0;
      const answer = text(await client.callTool({ name: tool, arguments: args }));
      assert.match(answer, expected, tool);
      assert.match(answer, /Nothing was changed/, tool);
      assert.deepEqual(reached, [], `${tool} ${JSON.stringify(args)}: no card and no daemon call`);
      assert.ok(!answer.includes(VALUE), "never echoes a value");
    }
    // The older name is refused before any of that, and reaches nothing either.
    reached.length = 0;
    const older = await client.callTool({ name: "create_public_file_link", arguments: { purpose: "share", path: "x.pdf" } });
    assert.equal(older.isError, true);
    assert.match(text(older), /nothing was run\. Call `add_credential` with type `public_link`\./);
    assert.deepEqual(reached, [], "no card and no daemon call for a retired name");
    // A call that fits still reaches the share link's card (denied here).
    reached.length = 0;
    await client.callTool({ name: "add_credential", arguments: { type: "public_link", purpose: "share", path: "x.pdf" } });
    assert.ok((reached as string[]).includes("approval"), "a valid share call asks for approval");
  } finally {
    await client.close(); await server.close();
  }
});
