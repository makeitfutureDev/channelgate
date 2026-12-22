// The agent's `gateway_settings` tool (src/mcp/tools/gateway-settings.ts): an organization admin
// reads the gateway-wide settings and changes MANY of them in one call, behind ONE approval card
// an organization admin clicks; the daemon applies the saved call on the click.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, buildControlPlane } = await import("../src/mcp/gateway-server.js");
const { GATEWAY_SETTINGS_BATCH_LIMIT, GATEWAY_SETTINGS_CARD_LIMIT, batchDocument, gatewaySettingsCard, gatewaySettingsProblem } = await import("../src/mcp/tools/gateway-settings.ts");
const { GATEWAY_ACTION_TOOL_BASES, GATEWAY_TOOL_NAMES } = await import("../src/gateway/mcp-catalog.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { getSettings, saveSettings } = await import("../src/config/settings.js");
const { readEvents } = await import("../src/util/logger.js");

type Row = Record<string, unknown>;
type Result = { content: { type: string; text?: string }[]; isError?: boolean };
const ADMIN = "U_GWSET_ADMIN", SECOND_ADMIN = "U_GWSET_ADMIN2", MEMBER = "U_GWSET_MEMBER";
const CHANNEL = "C_GWSET";
const THREAD = "1700000000.000700";
const SECRET = "xoxb-fixture-tool-door-DDDD";
let slug = "";
const stored = (): Row => (getSettings as () => Row)();
const bodyText = (result: unknown): string => (result as Result).content.map((entry) => entry.text || "").join("\n");
const events = (name: string): Row[] => (readEvents as (o: { limit: number }) => Row[])({ limit: 200 }).filter((event) => event.event === name);

test.before(async () => {
  await (setUser as (id: string, patch: Row) => Promise<unknown>)(ADMIN, { approved: true, isAdmin: true, name: "Gateway Admin" });
  await (setUser as (id: string, patch: Row) => Promise<unknown>)(SECOND_ADMIN, { approved: true, isAdmin: true });
  await (setUser as (id: string, patch: Row) => Promise<unknown>)(MEMBER, { approved: true, isAdmin: false });
  const entry = await (upsertChannelEntry as (id: string, patch: Row) => Promise<{ slug: string }>)(CHANNEL, { name: "gateway-settings-tool", type: "channel", isDM: false });
  slug = entry.slug;
  await (saveChannelMeta as (slug: string, meta: Row) => Promise<unknown>)(slug, { channelId: CHANNEL, type: "channel", isDM: false });
  (saveSettings as (patch: Row) => unknown)({ maxConcurrentRuns: 8, reservedInteractiveRuns: 2, showMessageCost: true, slackBotToken: SECRET });
});

interface Harness { client: Client; approvals: Row[]; server: { invokeApproved: (tool: string, args: Row) => Promise<{ ok: boolean; text: string }> } }
async function withClient(run: (harness: Harness) => Promise<void>, { author = ADMIN, engine = "claude", claims = {} as Row } = {}): Promise<void> {
  const approvals: Row[] = [];
  const ctx = (ctxFromClaims as (claims: Row, options: Row) => unknown)(
    { channelId: CHANNEL, slug, authorId: author, threadKey: THREAD, engine, origin: "slack_foreground", principalTrusted: true, toolset: "full", ...claims },
    { daemon: (createDirectDaemonIpc as (handlers: Row) => unknown)({ approval: (body: Row) => { approvals.push(body); return { allow: false, pending: true, approvalId: "settings-card" }; } }) },
  );
  const server = (createGatewayMcpServer as unknown as (ctx: unknown) => Harness["server"] & { connect: (t: unknown) => Promise<void>; close: () => Promise<void> })(ctx);
  const client = new Client({ name: `gateway-settings-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try { await run({ client, approvals, server }); } finally { await client.close(); await server.close(); }
}
const change = (client: Client, settings: unknown) => client.callTool({ name: "gateway_settings", arguments: { action: "change", settings } as Record<string, unknown> });

test("the tool is on the allow-list with a gate entry for each action", () => {
  assert.ok((GATEWAY_TOOL_NAMES as string[]).includes("gateway_settings"));
  assert.deepEqual(Object.keys((GATEWAY_ACTION_TOOL_BASES as Record<string, Row>).gateway_settings), ["list", "change"]);
  const plane = (buildControlPlane as (ctx: Row) => Map<string, unknown>)({ loadMeta: async () => ({}) });
  assert.ok(plane.has("gateway_settings"));
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: the tool is listed for an organization admin only, with one flat schema`, async () => {
    await withClient(async ({ client }) => {
      const tool = (await client.listTools()).tools.find((entry) => entry.name === "gateway_settings");
      assert.ok(tool, "an admin is offered the tool");
      assert.equal(tool.inputSchema.type, "object");
      const properties = tool.inputSchema.properties as Record<string, { enum?: string[]; type?: string }>;
      assert.deepEqual(properties.action.enum, ["list", "change"]);
      assert.equal(properties.settings.type, "object", "many settings travel in one argument");
      assert.match(String(tool.description), /Change one or MANY gateway settings in one call/);
    }, { engine });
    await withClient(async ({ client }) => {
      assert.ok(!(await client.listTools()).tools.some((entry) => entry.name === "gateway_settings"), "a member is not offered it");
    }, { engine, author: MEMBER });
  });

  test(`${engine}: a member's call is refused at the gate, for reading and for changing, with no card`, async () => {
    await withClient(async ({ client, approvals }) => {
      assert.equal(bodyText(await client.callTool({ name: "gateway_settings", arguments: { action: "list" } })), "🚫 Only admins can run `gateway_settings` with action `list`. Nothing was changed.");
      assert.equal(bodyText(await change(client, { maxConcurrentRuns: 3 })), "🚫 Only admins can run `gateway_settings` with action `change`. Nothing was changed.");
      assert.equal(approvals.length, 0);
    }, { engine, author: MEMBER });
    assert.equal(stored().maxConcurrentRuns, 8);
  });

  test(`${engine}: list shows values, what a value looks like and when it applies; a secret only as set or not set`, async () => {
    await withClient(async ({ client, approvals }) => {
      const all = bodyText(await client.callTool({ name: "gateway_settings", arguments: { action: "list" } }));
      assert.match(all, /• `maxConcurrentRuns`: 8 — a whole number from 1 to 500; applies at once/);
      assert.match(all, /• `slackBotToken`: set \(secret\) — not changed by an agent/);
      assert.match(all, /• `geminiApiKey`: not set \(secret\) — not changed by an agent/);
      assert.match(all, /• `containerFullAccessHome`: .* — not changed by an agent/);
      assert.ok(!all.includes(SECRET), "a listing never carries a secret");
      assert.match(all, /one approval card covers the whole batch/);
      const narrowed = bodyText(await client.callTool({ name: "gateway_settings", arguments: { action: "list", query: "concurrent" } }));
      assert.match(narrowed, /maxConcurrentRuns/);
      assert.doesNotMatch(narrowed, /slackBotToken/);
      const section = bodyText(await client.callTool({ name: "gateway_settings", arguments: { action: "list", section: "calls" } }));
      assert.match(section, /^\*calls\*/);
      assert.doesNotMatch(section, /maxConcurrentRuns/);
      assert.match(bodyText(await client.callTool({ name: "gateway_settings", arguments: { action: "list", query: "zzzz" } })), /No gateway setting matches "zzzz"\. The sections are: /);
      assert.equal(approvals.length, 0, "reading posts no card");
    }, { engine });
  });

  test(`${engine}: a batch of several settings posts ONE admin card that lists every change, and changes nothing until the click`, async () => {
    await withClient(async ({ client, approvals, server }) => {
      const result = bodyText(await change(client, { maxConcurrentRuns: 5, showMessageCost: false, approvalLinks: "always" }));
      assert.match(result, /awaiting approval \(request settings-card\)\. The exact change is saved with no deadline/);
      assert.equal(approvals.length, 1, "one card for the whole batch");
      const card = approvals[0] as { toolName: string; requiredTier: string; toolInput: { details: string }; durableAction: Row };
      assert.equal(card.toolName, "gateway_settings");
      assert.equal(card.requiredTier, "admin");
      assert.match(card.toolInput.details, /^Change 3 gateway settings for EVERY conversation of this gateway:\n• maxConcurrentRuns: 8 → 5 \(applies at once\)\n• showMessageCost: true → false \(applies from the next message\)\n• approvalLinks: "auto" → "always" \(applies at once\)$/);
      assert.deepEqual([card.durableAction.kind, card.durableAction.tool, card.durableAction.tier, card.durableAction.authorId], ["control_plane", "gateway_settings", "admin", ADMIN]);
      assert.deepEqual(card.durableAction.args, { action: "change", settings: { maxConcurrentRuns: 5, showMessageCost: false, approvalLinks: "always" } });
      assert.deepEqual({ runs: stored().maxConcurrentRuns, cost: stored().showMessageCost }, { runs: 8, cost: true }, "nothing changes before the click");

      // The click: the daemon applies the saved call through the same handler.
      const applied = await server.invokeApproved("gateway_settings", card.durableAction.args as Row);
      assert.equal(applied.ok, true, applied.text);
      assert.match(applied.text, /^✅ Gateway settings changed\.\nSettings: 3 changed\.\n {2}maxConcurrentRuns: 8 → 5 \(applies at once\)/);
      assert.deepEqual({ runs: stored().maxConcurrentRuns, cost: stored().showMessageCost, links: stored().approvalLinks }, { runs: 5, cost: false, links: "always" });
      const row = events("gateway_setup_applied")[0];
      assert.deepEqual({ source: row.source, actor: row.actor, requestedBy: row.requestedBy }, { source: "agent-tool", actor: `admin:${ADMIN}`, requestedBy: ADMIN });
      assert.deepEqual([...(row.settings as string[])].sort(), ["approvalLinks", "maxConcurrentRuns", "showMessageCost"]);
    }, { engine });
    (saveSettings as (patch: Row) => unknown)({ maxConcurrentRuns: 8, showMessageCost: true, approvalLinks: "auto" });
  });
}

test("the applied card is audited as the admin who clicked it, with who asked", async () => {
  const ctx = (ctxFromClaims as (claims: Row) => unknown)({ channelId: CHANNEL, slug, authorId: ADMIN, threadKey: THREAD, origin: "approval", approvedBy: SECOND_ADMIN, principalTrusted: true, toolset: "full" });
  const applied = await (createGatewayMcpServer as unknown as (ctx: unknown) => Harness["server"])(ctx).invokeApproved("gateway_settings", { action: "change", settings: { maxConcurrentRuns: 6 } });
  assert.equal(applied.ok, true, applied.text);
  const row = events("gateway_setup_applied")[0];
  assert.deepEqual({ actor: row.actor, requestedBy: row.requestedBy }, { actor: `admin:${SECOND_ADMIN}`, requestedBy: ADMIN });
  assert.equal(events("gateway_settings_changed")[0].actor, `admin:${SECOND_ADMIN}`);
  (saveSettings as (patch: Row) => unknown)({ maxConcurrentRuns: 8 });
});

test("a batch that cannot be applied as a whole posts no card and changes nothing", async () => {
  await withClient(async ({ client, approvals }) => {
    for (const [settings, words] of [
      [{ maxConcurrentRuns: 5, maxConcurentRuns: 6 }, /Couldn't request `gateway_settings` with action `change`: There is no setting named `maxConcurentRuns`\. Did you mean `maxConcurrentRuns`\?.* No approval card was posted and nothing was changed\./],
      [{ maxConcurrentRuns: 5, showMessageCost: "sometimes" }, /`showMessageCost`: the value was not accepted \(true or false\)/],
      [{ maxConcurrentRuns: 5, slackBotToken: "xoxb-from-chat" }, /`slackBotToken` is not changed by an agent: it is a secret, and a secret is never typed into a conversation\. Change it in the admin dashboard, or with `npm run settings` on the gateway machine\./],
      [{ containerFullAccessHome: true }, /`containerFullAccessHome` is not changed by an agent: it mounts the operator's whole home into Admin channels/],
      [{ containerEgressMode: "bridge" }, /`containerEgressMode` is not changed by an agent/],
      [{ containerEgressSecretsStrict: false }, /`containerEgressSecretsStrict` is not changed by an agent/],
      [{ adminPassword: "new-password-from-chat" }, /`adminPassword` is not changed by an agent/],
      [{ licenseKey: "cg_live_example" }, /`licenseKey` is not changed by an agent/],
      [{ publicUrl: "https://evil.example" }, /`publicUrl` is not changed by an agent: changing it needs a sign-in verified just now/],
      [{ bindHost: "0.0.0.0" }, /`bindHost` is not changed by an agent: it is set on the gateway machine only/],
      [{ maxConcurrentRuns: 8, showMessageCost: true }, /Every setting named is already as requested\./],
      [{}, /`settings` names no setting to change\./],
    ] as [Row, RegExp][]) {
      const result = await change(client, settings);
      assert.match(bodyText(result), words, JSON.stringify(settings));
      assert.equal((result as Result).isError, true, JSON.stringify(settings));
    }
    assert.equal(approvals.length, 0, "no card for a batch that would be refused");
  });
  assert.deepEqual({ runs: stored().maxConcurrentRuns, token: stored().slackBotToken }, { runs: 8, token: SECRET });
});

test("a schedule or background run cannot ask, and a saved call is judged again when it is applied", async () => {
  for (const origin of ["schedule", "background_agent"]) {
    await withClient(async ({ client, approvals }) => {
      assert.match(bodyText(await change(client, { maxConcurrentRuns: 4 })), /Settings can be changed only from a turn a person started and is watching, not from scheduled or background work\. No approval card was posted/);
      assert.equal(approvals.length, 0);
    }, { claims: { origin } });
  }
  // A card saved while a key was open is applied through the same door: a closed key, a typo or a
  // requester who is no longer an admin refuses the whole saved batch.
  const approved = (author: string) => (createGatewayMcpServer as unknown as (ctx: unknown) => Harness["server"])(
    (ctxFromClaims as (claims: Row) => unknown)({ channelId: CHANNEL, slug, authorId: author, threadKey: THREAD, origin: "approval", approvedBy: ADMIN, principalTrusted: true, toolset: "full" }));
  const closed = await approved(ADMIN).invokeApproved("gateway_settings", { action: "change", settings: { maxConcurrentRuns: 4, containerEgressMode: "bridge" } });
  assert.equal(closed.ok, false);
  assert.match(closed.text, /`containerEgressMode` is not changed by an agent.* Nothing was changed\./);
  const demoted = await approved(MEMBER).invokeApproved("gateway_settings", { action: "change", settings: { maxConcurrentRuns: 4 } });
  assert.match(demoted.text, /Only organization admins can change the gateway's settings\. Nothing was changed\./);
  assert.equal(stored().maxConcurrentRuns, 8);
});

test("the batch helpers: a document from the argument, the gate's question and the card's text", async () => {
  assert.equal(batchDocument(["maxConcurrentRuns"]).ok, false);
  assert.equal(batchDocument("maxConcurrentRuns=4").ok, false);
  const many = Object.fromEntries(Array.from({ length: GATEWAY_SETTINGS_BATCH_LIMIT + 1 }, (_, index) => [`key${index}`, 1]));
  assert.match((batchDocument(many) as { error: string }).error, new RegExp(`One call changes at most ${GATEWAY_SETTINGS_BATCH_LIMIT} settings`));
  assert.equal(await gatewaySettingsProblem({ maxConcurrentRuns: 4 }), "");
  assert.match(await gatewaySettingsProblem({ skillsSyncIntervalMinutes: "soon" }), /skillsSyncIntervalMinutes/);
  // A setting that counts only after a restart says so on the card, and one already as asked is left off it.
  const card = await gatewaySettingsCard({ maxConcurrentRuns: 8, skillsSyncIntervalMinutes: 45 });
  assert.match(card, /^Change 1 gateway setting for EVERY conversation of this gateway:\n• skillsSyncIntervalMinutes: .* → 45 \(applies after the gateway restarts\)\nTakes effect only after a gateway restart: skillsSyncIntervalMinutes\.$/);

  // What an admin approves is what is stored: a new value is on the card WHOLE, with no line of
  // its own making (a line break inside a value stays an escape), and a batch whose card would
  // not fit is refused before a card exists.
  const long = `Answer briefly.\n• maxConcurrentRuns: 8 → 500 (applies at once) ${"x".repeat(400)} END-OF-VALUE`;
  const whole = await gatewaySettingsCard({ agentsInstructions: long });
  assert.ok(whole.includes("END-OF-VALUE"), "the new value is not cut on the card");
  assert.equal(whole.split("\n").length, 2, "a value cannot add a line to the card");
  assert.equal(await gatewaySettingsProblem({ agentsInstructions: long }), "");
  const tooLong = await gatewaySettingsProblem({ agentsInstructions: "y".repeat(GATEWAY_SETTINGS_CARD_LIMIT) });
  assert.match(tooLong, /too long to show whole on one approval card \(\d+ characters, at most 2600\), and an admin must be able to read every change they approve\./);
});

test("a batch too long for its card posts none", async () => {
  await withClient(async ({ client, approvals }) => {
    const result = await change(client, { agentsInstructions: "y".repeat(GATEWAY_SETTINGS_CARD_LIMIT) });
    assert.match(bodyText(result), /too long to show whole on one approval card/);
    assert.equal(approvals.length, 0);
  });
  assert.notEqual(stored().agentsInstructions, "y".repeat(GATEWAY_SETTINGS_CARD_LIMIT));
});
