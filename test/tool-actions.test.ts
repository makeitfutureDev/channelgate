// Gateway tools with an `action` (src/mcp/tool-actions.ts), their per-action audience
// (src/mcp/tool-audience.ts) and their per-action gate (gateByAction in src/mcp/gateway-server.js).
// What this file holds the change to:
//   1. the schema is ONE top-level object (an OpenAI/Codex function schema must be), and each
//      action's own fields are checked strictly, with a wrong field answered in words;
//   2. each caller is listed only the actions offered to them — admin, manager, member, the owner
//      of a direct message, a caller with no standing — and a tool none of whose actions is offered
//      is not listed; every other tool's listing is untouched;
//   3. listing never authorizes: a hidden action called by name reaches the gate and is refused
//      in words, and the gate decides each action by its own entry (card, tier, prepared arguments,
//      card labels, inline answer);
//   4. the warm pool's audience stamp does not change;
//   5. a progress line names an action and its subject, never a credential.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { ensureTestEnv } from "./helpers.js";
import { LISTING_ADMIN, LISTING_MANAGER, LISTING_MEMBER, seedToolListing, withGatewayClient, type ListingPlace } from "./fixtures/gateway-tool-listing.ts";

ensureTestEnv();
const load = (name: string) => import(name);
const { actionTool, actionToolDescription } = await import("../src/mcp/tool-actions.ts");
const { actionAudiencesOf, audience, audienceOf, audienceStamp, mostOpenAudience, offeredActions, NO_STANDING } = await import("../src/mcp/tool-audience.ts");
const { gateByAction, gateEntryFor, gateAuthz, gateCardTier, AGENT_MESSAGE_TOOLSET } = await load("../src/mcp/gateway-server.js");
const { toolTarget } = await load("../src/engines/stream.js");
const { agentPrincipal } = await load("../src/config/api-principal.js");

let places: ListingPlace[] = [];
test.before(async () => { places = await seedToolListing(); });

const bodyText = (result: any) => (result.content || []).map((entry: any) => entry.text || "").join("\n");
const ok = (message: string) => ({ content: [{ type: "text", text: message }] });

// A probe family with one action per audience. Each handler refuses a caller without the rank in
// its own words, as a real handler does, and records what it ran.
function probe(ran: string[]) {
  const record = (action: string) => async (args: Record<string, unknown>) => { ran.push(`${action} ${JSON.stringify(args)}`); return ok(`${action} done`); };
  return {
    name: "probe_family",
    header: "A probe family of operations.",
    actions: {
      show: { audience: "everyone" as const, fields: { name: z.string().optional() }, line: "show the probe", handler: record("show") },
      change: { audience: "manager" as const, fields: { name: z.string(), enabled: z.boolean() }, line: "change the probe (managers)", handler: record("change") },
      wipe: { audience: "admin" as const, fields: { name: z.string() }, line: "wipe the probe (admins)", handler: record("wipe") },
      mine: { audience: "dm-owner" as const, fields: {}, line: "the owner's own probe", handler: record("mine") },
    },
    replaces: ["old_probe_show", "old_probe_wipe"],
  };
}

async function withProbe<T>(claims: Record<string, unknown>, use: (client: any, server: any, ran: string[], approvals: any[]) => Promise<T>, gate?: (server: any) => unknown, overrides: Record<string, unknown> = {}): Promise<T> {
  const ran: string[] = [];
  const approvals: any[] = [];
  const handlers = { approval: (body: any) => { approvals.push(body); return body.durableAction ? { pending: true, approvalId: `probe-${approvals.length}` } : { allow: true }; } };
  return withGatewayClient(claims, async (client, server, ctx) => {
    if (gate) server.controlPlane.set("probe_family", gate(server));
    actionTool(server, ctx, probe(ran));
    return use(client, server, ran, approvals);
  }, { handlers, overrides });
}

const listedProbe = async (client: any) => ((await client.listTools()).tools as any[]).find((tool) => tool.name === "probe_family");

// ── 1. The schema and the per-action check ───────────────────────────────────────────────────

// Every audience at once: the owner of a direct message who is also an admin.
const EVERY_AUDIENCE = { requireAdmin: async () => true, requireManage: async () => true };

test("an action tool has one top-level object schema: a required action enum and every field optional", async () => {
  await withProbe({ ...places[0].dm, authorId: LISTING_MEMBER }, async (client) => {
    const tool = await listedProbe(client);
    const schema = tool.inputSchema;
    assert.equal(schema.type, "object");
    for (const key of ["anyOf", "oneOf", "allOf", "not"]) assert.equal(schema[key], undefined, `no top-level ${key}`);
    assert.deepEqual(schema.required, ["action"]);
    assert.deepEqual(schema.properties.action.enum, ["show", "change", "wipe", "mine"]);
    assert.deepEqual(Object.keys(schema.properties).sort(), ["action", "enabled", "name"]);
    assert.equal(tool.description, [
      "A probe family of operations.", "Actions:", "- `show`: show the probe", "- `change`: change the probe (managers)",
      "- `wipe`: wipe the probe (admins)", "- `mine`: the owner's own probe", "Replaces: old_probe_show, old_probe_wipe",
    ].join("\n"));
  }, undefined, EVERY_AUDIENCE);
});

test("each action's own fields are checked strictly and a wrong field is answered in words", async () => {
  await withProbe({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client, _server, ran) => {
    const stray = await client.callTool({ name: "probe_family", arguments: { action: "show", enabled: true } });
    assert.equal(stray.isError, true);
    assert.equal(bodyText(stray), "`probe_family` with action `show`: `enabled` is not an argument of this action. It takes `name`. Nothing was changed.");
    const missing = await client.callTool({ name: "probe_family", arguments: { action: "change", name: "x" } });
    assert.equal(missing.isError, true);
    assert.match(bodyText(missing), /^`probe_family` with action `change`: `enabled`: .+ It takes `name`, `enabled`\. Nothing was changed\.$/);
    const bare = await client.callTool({ name: "probe_family", arguments: { action: "mine", name: "x" } });
    assert.match(bodyText(bare), /`name` is not an argument of this action\. It takes no other arguments\./);
    assert.deepEqual(ran, [], "no handler ran on a wrong call");
    const good = await client.callTool({ name: "probe_family", arguments: { action: "change", name: "x", enabled: false } });
    assert.equal(bodyText(good), "change done");
    assert.deepEqual(ran, ['change {"name":"x","enabled":false}'], "the handler gets the action's own fields, not the action");
    // An action that is not one of the tool's is the protocol's refusal, before the handler.
    const unknown = await client.callTool({ name: "probe_family", arguments: { action: "nope" } });
    assert.equal(unknown.isError, true);
    assert.deepEqual(ran.length, 1);
  });
});

test("a malformed action tool is refused at registration", async () => {
  await withGatewayClient({ ...places[0].channel, authorId: LISTING_ADMIN }, async (_client, server, ctx) => {
    const handler = async () => ok("x");
    assert.throws(() => actionTool(server, ctx, { name: "bad_empty", header: "x", actions: {} }), /declares no action/);
    assert.throws(() => actionTool(server, ctx, { name: "bad_name", header: "x", actions: { "Do-It": { audience: "everyone", line: "x", handler } } }), /not a snake_case name/);
    assert.throws(() => actionTool(server, ctx, { name: "bad_field", header: "x", actions: { go: { audience: "everyone", fields: { action: z.string() }, line: "x", handler } } }), /field named "action"/);
    assert.throws(() => actionTool(server, ctx, { name: "bad_line", header: "x", actions: { go: { audience: "everyone", line: " ", handler } } }), /no description line/);
    assert.throws(() => actionTool(server, ctx, { name: "bad_audience", header: "x", actions: { go: { audience: "members" as any, line: "x", handler } } }), /unknown gateway tool audience/);
  });
});

// ── 2. What each caller is offered ───────────────────────────────────────────────────────────

test("the action enum and the description lines are narrowed to the caller's actions, on every chat system", async () => {
  for (const place of places) {
    const cases: [string, Record<string, unknown>, string[] | null][] = [
      ["admin", { ...place.channel, authorId: LISTING_ADMIN }, ["show", "change", "wipe"]],
      ["manager", { ...place.channel, authorId: LISTING_MANAGER }, ["show", "change"]],
      ["member", { ...place.channel, authorId: LISTING_MEMBER }, ["show"]],
      ["owner of a direct message", { ...place.dm, authorId: LISTING_MEMBER }, ["show", "mine"]],
      ["no standing (an agent message)", { ...place.channel, authorId: agentPrincipal("other-channel"), toolset: AGENT_MESSAGE_TOOLSET, origin: "agent_message" }, ["show"]],
      ["unvouched run naming a member", { ...place.channel, authorId: LISTING_MEMBER, principalTrusted: false, origin: "api_foreground" }, ["show"]],
    ];
    for (const [label, claims, expected] of cases) {
      await withProbe(claims, async (client) => {
        const tool = await listedProbe(client);
        assert.ok(tool, `${place.platform}, ${label}: listed`);
        assert.deepEqual(tool.inputSchema.properties.action.enum, expected, `${place.platform}, ${label}: enum`);
        const lines = tool.description.split("\n").filter((line: string) => line.startsWith("- `")).map((line: string) => line.slice(3, line.indexOf("`", 3)));
        assert.deepEqual(lines, expected, `${place.platform}, ${label}: description lines`);
        assert.match(tool.description, /^A probe family of operations\.\nActions:\n/);
        assert.match(tool.description, /\nReplaces: old_probe_show, old_probe_wipe$/);
        // Only the listing is narrowed: the fields stay, and the schema keeps its shape.
        assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ["action", "enabled", "name"]);
      });
    }
  }
});

test("a tool none of whose actions is offered is not listed, and the rest of the listing is untouched", async () => {
  const claims = { ...places[0].channel, authorId: LISTING_MEMBER };
  const plain = await withGatewayClient(claims, async (client) => (await client.listTools()).tools);
  await withGatewayClient(claims, async (client, server, ctx) => {
    actionTool(server, ctx, { name: "admins_only_family", header: "Admins.", actions: {
      purge: { audience: "admin", line: "purge", handler: async () => ok("x") },
      tune: { audience: "manager", line: "tune", handler: async () => ok("x") },
    } });
    const tools = (await client.listTools()).tools;
    assert.equal(tools.some((tool: any) => tool.name === "admins_only_family"), false);
    assert.deepEqual(tools, plain, "every other tool is listed exactly as without the action tool");
    // Registered all the same: called by name it reaches its handler, which decides.
    assert.equal(server.toolAudiences.get("admins_only_family"), "manager");
  });
});

test("a tool's audience is the most open of its actions, and the stamp of the warm pool is unchanged", () => {
  assert.equal(mostOpenAudience(["admin"]), "admin");
  assert.equal(mostOpenAudience(["admin", "manager"]), "manager");
  assert.equal(mostOpenAudience(["admin", "everyone"]), "everyone");
  assert.equal(mostOpenAudience(["manager", "always"]), "always");
  assert.equal(mostOpenAudience(["dm-owner"]), "dm-owner");
  assert.equal(mostOpenAudience(["dm-owner", "admin"]), "everyone", "no single audience holds both; the listing narrows per caller");
  assert.throws(() => mostOpenAudience([]), /at least one action/);
  const definition = { description: "x" };
  const defined = audience("everyone", { description: "plain" });
  assert.equal(actionAudiencesOf(defined), undefined, "a plain tool has no actions");
  assert.equal(offeredActions(defined, NO_STANDING), undefined);
  assert.equal(actionToolDescription(defined), undefined);
  assert.equal(audienceOf(definition), undefined);
  // The stamp reads the caller's facts only, never a tool: action tools cannot change it.
  const facts = [{ admin: true, manager: true, dmOwner: false }, { admin: false, manager: true, dmOwner: false }, { admin: false, manager: false, dmOwner: true }, NO_STANDING];
  assert.deepEqual(facts.map(audienceStamp), ["am", "m", "d", ""]);
});

// ── 3. Listing never authorizes: the gate decides per action ─────────────────────────────────

const AUTOMATIC = () => null;
const probeGate = () => gateByAction({
  show: { authz: "any", details: AUTOMATIC },
  change: { authz: "manage", details: AUTOMATIC },
  wipe: { authz: "admin", details: ({ name }: { name: string }) => `Wipe the probe ${name}?` },
});

test("a hidden action called by name is refused by its gate entry in words, and its handler never runs", async () => {
  for (const place of places) {
    await withProbe({ ...place.channel, authorId: LISTING_MEMBER }, async (client, _server, ran, approvals) => {
      const tool = await listedProbe(client);
      assert.deepEqual(tool.inputSchema.properties.action.enum, ["show"]);
      const wipe = await client.callTool({ name: "probe_family", arguments: { action: "wipe", name: "x" } });
      assert.equal(bodyText(wipe), "🚫 Only admins can run `probe_family` with action `wipe`. Nothing was changed.");
      const change = await client.callTool({ name: "probe_family", arguments: { action: "change", name: "x", enabled: true } });
      assert.equal(bodyText(change), "🚫 Only this channel's managers (or an admin) can run `probe_family` with action `change`. Nothing was changed.");
      // An action the gate has no entry for is refused before any card: never ungated by omission.
      const mine = await client.callTool({ name: "probe_family", arguments: { action: "mine" } });
      assert.equal(mine.isError, true);
      assert.equal(bodyText(mine), "Couldn't request `probe_family` with action `mine`: the gate has no entry for action `mine`. No approval card was posted and nothing was changed.");
      assert.deepEqual([ran, approvals], [[], []], `${place.platform}: no handler ran and no card was posted`);
      const show = await client.callTool({ name: "probe_family", arguments: { action: "show" } });
      assert.equal(bodyText(show), "show done");
    }, probeGate);
  }
});

test("an action's own entry posts its card: saved with the action, at the action's tier", async () => {
  await withProbe({ ...places[0].channel, authorId: LISTING_ADMIN }, async (client, _server, ran, approvals) => {
    const pending = await client.callTool({ name: "probe_family", arguments: { action: "wipe", name: "x" } });
    assert.match(bodyText(pending), /^⏳ `probe_family` with action `wipe` is awaiting approval \(request probe-1\)\./);
    assert.equal(approvals.length, 1);
    const [request] = approvals;
    assert.equal(request.toolName, "probe_family");
    assert.equal(request.toolInput.details, "Wipe the probe x?");
    assert.equal(request.requiredTier, "admin");
    assert.deepEqual([request.approveText, request.denyText], ["Approve", "Deny"]);
    assert.deepEqual(request.durableAction.args, { action: "wipe", name: "x" }, "the saved call carries its action");
    assert.equal(request.durableAction.tool, "probe_family");
    assert.deepEqual(ran, [], "nothing runs until the click");
    // The automatic actions of the same tool run at once.
    assert.equal(bodyText(await client.callTool({ name: "probe_family", arguments: { action: "change", name: "x", enabled: true } })), "change done");
  }, probeGate);
});

test("a gated action's own fields are checked before the gate: a call that could never apply posts no card", async () => {
  for (const place of places) {
    await withProbe({ ...place.channel, authorId: LISTING_ADMIN }, async (client, _server, ran, approvals) => {
      // A required field missing: answered in words, with no card and no saved call.
      const missing = await client.callTool({ name: "probe_family", arguments: { action: "wipe" } });
      assert.equal(missing.isError, true);
      assert.match(bodyText(missing), /^`probe_family` with action `wipe`: `name`: .+ It takes `name`\. Nothing was changed\.$/);
      // Another action's field: the same.
      const stray = await client.callTool({ name: "probe_family", arguments: { action: "wipe", name: "x", enabled: true } });
      assert.equal(bodyText(stray), "`probe_family` with action `wipe`: `enabled` is not an argument of this action. It takes `name`. Nothing was changed.");
      assert.deepEqual([ran, approvals], [[], []], `${place.platform}: no card was posted and no handler ran`);
      // A good call posts the card, and the saved call holds the action and its own fields only.
      assert.match(bodyText(await client.callTool({ name: "probe_family", arguments: { action: "wipe", name: "x" } })), /awaiting approval/);
      assert.equal(approvals.length, 1);
      assert.deepEqual(approvals[0].durableAction.args, { action: "wipe", name: "x" });
      assert.equal(approvals[0].toolInput.details, "Wipe the probe x?");
    }, probeGate);
  }
});

test("declared gate fields apply per action: prepared arguments keep the action, labels, inline cards", async () => {
  const gate = () => gateByAction({
    show: { authz: "any", inline: true, details: () => "Show it here?" },
    change: { authz: "any", tier: "owner",
      prepare: { failure: "Couldn't prepare the change", run: async (args: any) => {
        if (args.name === "bad") throw new Error("that name is not allowed");
        return { args: { name: String(args.name).toLowerCase(), enabled: args.enabled }, skipCard: args.name === "SAME" };
      } },
      details: ({ name }: any) => `Change ${name}?`,
      labels: () => ({ approve: "Change it", deny: "Keep it" }) },
    wipe: { authz: "admin", details: AUTOMATIC },
  });
  await withProbe({ ...places[0].channel, authorId: LISTING_MEMBER }, async (client, _server, ran, approvals) => {
    const pending = await client.callTool({ name: "probe_family", arguments: { action: "change", name: "LOUD", enabled: true } });
    assert.match(bodyText(pending), /awaiting approval/);
    assert.deepEqual(approvals[0].durableAction.args, { action: "change", name: "loud", enabled: true }, "canonical arguments, with the action");
    assert.deepEqual([approvals[0].approveText, approvals[0].denyText, approvals[0].requiredTier], ["Change it", "Keep it", "owner"]);
    assert.equal(bodyText(await client.callTool({ name: "probe_family", arguments: { action: "change", name: "bad", enabled: true } })), "Couldn't prepare the change: that name is not allowed");
    // Already in place: no card, the handler runs on the canonical arguments.
    assert.equal(bodyText(await client.callTool({ name: "probe_family", arguments: { action: "change", name: "SAME", enabled: false } })), "change done");
    assert.deepEqual(ran, ['change {"name":"same","enabled":false}']);
    // An inline card is answered in the turn and nothing is saved.
    const inline = await client.callTool({ name: "probe_family", arguments: { action: "show" } });
    assert.match(bodyText(inline), /^show done\nHuman approval was received before this tool executed/);
    assert.equal(approvals.at(-1).durableAction, undefined);
    assert.equal(approvals.length, 2);
  }, gate);
});

test("gateByAction composes the action's authz, tier, details and precheck, by action and by type", async () => {
  const gate = gateByAction({
    add: { authz: "admin", details: () => "card" },
    "add:secret": { authz: ({ scope }: any) => scope === "organization" ? "admin" : "any", tier: "owner", details: AUTOMATIC, precheck: () => "no" },
    remove: { authz: "manage", details: AUTOMATIC },
  });
  assert.equal(gateAuthz(gate, { action: "add" }), "admin");
  assert.equal(gateAuthz(gate, { action: "add", type: "secret", scope: "personal" }), "any");
  assert.equal(gateAuthz(gate, { action: "add", type: "secret", scope: "organization" }), "admin");
  assert.equal(gateAuthz(gate, { action: "add", type: "token" }), "admin", "a type without its own entry falls back to the action's");
  assert.equal(gateCardTier(gate, { action: "add", type: "secret" }), "owner");
  assert.equal(gateCardTier(gate, { action: "remove" }), "manage");
  assert.equal(await gate.details({ action: "add" }), "card");
  assert.equal(await gate.details({ action: "remove" }), null);
  assert.equal(await gate.precheck({ action: "add", type: "secret" }), "no");
  assert.equal(await gate.precheck({ action: "remove" }), "");
  assert.equal(gateEntryFor(gate, { action: "remove" }), gate.byAction.remove);
  const plain = { authz: "admin", details: AUTOMATIC };
  assert.equal(gateEntryFor(plain, { action: "remove" }), plain, "a tool without actions is its own entry");
  assert.match(await gateEntryFor(gate, { action: "other" }).precheck({ action: "other" }), /no entry for action `other`/);
  assert.throws(() => gateByAction({ add: { authz: "admin" } }), /declares no authz or details/);
});

// ── 5. Progress lines ───────────────────────────────────────────────────────────────────────

test("a progress line names a gateway action and its subject, and never a credential", () => {
  assert.equal(toolTarget("mcp__gateway__channel_folders", { action: "add", path: "/srv/shared", mode: "ro" }), "add /srv/shared");
  assert.equal(toolTarget("mcp__gateway__add_credential", { action: "add", type: "secret", name: "STRIPE_KEY", value: "sk_live_example" }), "add secret STRIPE_KEY");
  assert.equal(toolTarget("mcp__gateway__remove_credential", { action: "remove", type: "api_token", id: 42 }), "remove api_token 42");
  assert.equal(toolTarget("mcp__gateway__skill_sources", { action: "add", token: "ghp_example", url: "https://example.com/x.git" }), "add");
  assert.equal(toolTarget("mcp__gateway__gateway_license", { action: "set", key: "cg_live_example" }), "set");
  // Tools without an action: the old rule, minus any argument that may carry a credential.
  assert.equal(toolTarget("mcp__gateway__set_license_key", { key: "cg_live_example" }), "");
  assert.equal(toolTarget("mcp__gateway__set_my_composio_token", { token: "ak_example" }), "");
  assert.equal(toolTarget("mcp__gateway__set_secret", { scope: "personal", value: "sk_live_example", name: "STRIPE_KEY" }), "STRIPE_KEY");
  assert.equal(toolTarget("mcp__gateway__set_secret", { scope: "personal", value: "sk_live_example" }), "personal");
  assert.equal(toolTarget("mcp__gateway__add_my_ssh_key", { public_key: "ssh-ed25519 AAAA example" }), "");
  assert.equal(toolTarget("mcp__other__login", { password: "hunter2", api_key: "k", client_secret: "s", passphrase: "p" }), "");
  // Any spelling a third-party tool uses: camelCase, hyphens, capitals.
  for (const key of ["apiKey", "accessToken", "api-key", "APIKEY", "clientSecret", "Authorization", "refresh-token", "newPassword"]) {
    assert.equal(toolTarget("mcp__composio__connect", { [key]: "sk-live-123" }), "", key);
  }
  assert.equal(toolTarget("mcp__composio__connect", { apiKey: "sk-live-123", label: "work" }), "work", "the next useful field is still shown");
  for (const value of ["sk_live_example", "ghp_example", "cg_live_example", "ak_example", "hunter2"]) {
    for (const [name, input] of [["mcp__gateway__x", { action: "set", value }], ["mcp__gateway__x", { token: value }], ["mcp__x__y", { secret: value }]] as const) {
      assert.ok(!toolTarget(name, input).includes(value), `${name}: ${JSON.stringify(input)}`);
    }
  }
  // Unchanged elsewhere: a Claude built-in, and an action-less gateway tool's first useful field.
  assert.equal(toolTarget("Bash", { command: "ls -la" }), "ls -la");
  assert.equal(toolTarget("mcp__gateway__create_schedule", { prompt: "Remind me", cron: "0 9 * * 1" }), "Remind me");
  assert.equal(toolTarget("mcp__other__tool", { action: "add", text: "hello" }), "hello", "only the gateway's own tools use the action form");
});
