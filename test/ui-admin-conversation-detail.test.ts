// The Conversations editors' pure helpers (ui/admin-pages/channels/detail-model.ts), in Node. They
// are the release's ports of the legacy client-state helpers (public/admin-state.js and
// public/admin-conversation-templates.js), which other admin views still use: each is held to the
// legacy one input for input, so the two can never drift and the editors send the same bodies.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const model = await import("../ui/admin-pages/channels/detail-model.ts");
const legacy = await import("../public/admin-state.js");
const templates = await import("../public/admin-conversation-templates.js");

// Plain JavaScript on one side: the cases are untyped.
const call = (fn: unknown, args: unknown[]) => (fn as (...values: unknown[]) => unknown)(...args);

const MEMBERS = [
  { id: "U_ADMIN", name: "Admin Person", admin: true },
  { id: "U_MEMBER", name: "Member", approved: true, isExternal: true },
  { id: "U_FORMER", name: "Former Guest", approved: false },
  { id: "U_STRANGER", name: "Stranger" },
  { id: "G_GROUP", name: "A group", selectable: false, note: "a group cannot be named" },
  { id: "U_NOTE", selectable: false },
];

test("the named-member rows, save patch and accepted ids are the legacy ones", () => {
  for (const listed of [[], ["U_FORMER"], ["U_FORMER", "G_GROUP", "U_ADMIN"], [42]]) {
    assert.deepEqual(model.channelGuestItems(MEMBERS, listed), legacy.channelGuestItems(MEMBERS, listed), JSON.stringify(listed));
  }
  for (const args of [[false, ["U_A"], true], [true, ["U_A", "U_A", "U_B"], true], [true, ["U_A"]], [true, [], true]]) {
    assert.deepEqual(call(model.channelGuestSavePatch, args), call(legacy.channelGuestSavePatch, args));
  }
  for (const args of [[false, ["U_A"]], [true, ["U_A", "U_A", 7]], [true, null]]) {
    assert.deepEqual(call(model.channelGuestAcceptedIds, args), call(legacy.channelGuestAcceptedIds, args));
  }
  for (const label of ["Google Chat", "Microsoft Teams", ""]) assert.equal(model.channelGuestLoadingText(label), legacy.channelGuestLoadingText(label));
});

test("the roster is read from the conversation's own encoded member endpoint, never the directory", async () => {
  const paths: string[] = [];
  const answer = { platformLabel: "Google Chat", members: MEMBERS, notes: ["Some members were left out.", ""] };
  const api = { get: async (path: string) => { paths.push(path); return answer; } } as never;
  const roster = await model.loadChannelGuestRoster(api, "spaces/AB/C", ["U_FORMER"]);
  const before = await legacy.loadChannelGuestRoster(async (path: string) => { paths.push(path); return answer; }, "spaces/AB/C", ["U_FORMER"]);
  assert.deepEqual(roster.items, before.items);
  assert.deepEqual(roster.notes, before.notes);
  assert.deepEqual(paths, ["/api/channels/spaces%2FAB%2FC/members", "/api/channels/spaces%2FAB%2FC/members"]);
  await assert.rejects(model.loadChannelGuestRoster({ get: async () => ({ platformLabel: "Microsoft Teams", members: null }) } as never, "C"), /Microsoft Teams did not return a valid member roster/);
});

test("a saved record reconciles exactly as the legacy editor did, token echoes becoming has/last4", () => {
  const cases = [
    [{ allowedMcps: [{ name: "old" }], skills: ["a"] }, { allowedMcps: [], skills: ["b"], composioToken: "shared-token-1234" }],
    [{ composioToken: "old", hasComposioToken: true, composioTokenLast4: "old4" }, { composioToken: "" }],
    [{}, { makeToolboxUrl: "https://example.test/mcp", makeToolboxKey: "channel-key-9876" }],
    [{ hasMakeToolboxKey: true, makeToolboxKeyLast4: "9876" }, { makeToolboxUrl: "", makeToolboxKey: "" }],
    [{ engine: "codex" }, { workDir: "" }],
  ];
  for (const [current, saved] of cases) assert.deepEqual(model.reconcileChannelMeta(current, saved), legacy.reconcileChannelMeta(current, saved));
});

test("the connection keys, the MCP selection capture and the skill options are the legacy ones", () => {
  for (const entry of [
    { key: "app:gmail" }, { kind: "tool-group", id: "boost_space", serverName: "codex_apps", toolPrefix: "boost_space" },
    { kind: "server", id: "linear", serverName: "linear-remote" }, { name: "custom-x" }, { serverName: "srv" }, { id: "only-id" }, "plain", "", null, 5,
  ]) assert.equal(model.connectionEntryKey(entry), legacy.connectionEntryKey(entry), JSON.stringify(entry));
  const state = { connections: ["server:a", "server:a"], "codex-channel": ["x"] };
  for (const args of [["connections", ["server:b"], false], ["connections", ["server:b"], true], ["codex-channel", [], false], ["other", ["z"], false]]) {
    assert.deepEqual(call(model.captureGrantMcpSelection, [state, ...args]), call(legacy.captureGrantMcpSelection, [state, ...args]));
  }
  assert.deepEqual([...model.MCP_LIST_IDS], [...legacy.MCP_LIST_IDS]);
  const personal = [{ slug: "mine", createdBy: "U1" }, { slug: "theirs", createdBy: "U2" }];
  for (const args of [
    [["deploy", "review"], ["review", "gone", "theirs"], { personal, ownerId: "U1" }],
    [["deploy"], ["theirs", " deploy "], { personal }],
    [[], [], {}],
  ]) {
    const now = call(model.accessGrantSkillOptions, args);
    assert.deepEqual(now, call(legacy.accessGrantSkillOptions, args));
    assert.deepEqual(call(model.accessGrantSkillSelection, [now, args[1]]), call(legacy.accessGrantSkillSelection, [now, args[1]]));
  }
});

test("a template save sends only what changed and retries an unrelated conflict once", async () => {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const conflict = (body: unknown) => Object.assign(new Error("conflict"), { status: 409, body });
  const run = async (save: typeof model.saveConversationTemplate | typeof templates.saveConversationTemplate, responses: unknown[]) => {
    calls.length = 0;
    const answers = [...responses];
    const put = async (path: string, body: Record<string, unknown>) => {
      calls.push({ path, body });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    };
    // The release's api.put(path, body), the legacy api(path, { method, body }).
    const api = Object.assign(async (path: string, request: { body: string }) => put(path, JSON.parse(request.body)), { put });
    try {
      return { result: await save({ api: api as never, id: "user", stored: { model: "opus", skills: ["a"] }, version: "v1", baseline: { model: "opus", skills: ["a"] }, values: { model: "sonnet", skills: ["a"] } }), calls: [...calls] };
    } catch (error) {
      return { error: (error as Error).message, calls: [...calls] };
    }
  };
  for (const responses of [
    [{ settingsVersion: "v2", dmTemplates: { user: { model: "sonnet" } } }],
    [conflict({ settingsVersion: "v3", dmTemplates: { user: { model: "opus", skills: ["a"] } } }), { settingsVersion: "v4" }],
    [conflict({ settingsVersion: "v3", dmTemplates: { user: { model: "haiku" } } })],
  ]) {
    const now = await run(model.saveConversationTemplate, responses);
    const before = await run(templates.saveConversationTemplate, responses);
    assert.deepEqual(now, before);
  }
  assert.deepEqual(model.templateConfig({ channelTemplate: { engine: "codex" } }, "channel"), templates.templateConfig({ channelTemplate: { engine: "codex" } }, "channel"));
  assert.deepEqual(model.CONVERSATION_TEMPLATES.map(({ id, title, description }) => ({ id, title, description })),
    templates.conversationTemplates.map(({ id, title, description }: { id: string; title: string; description: string }) => ({ id, title, description })));
});

test("a mode goes by name and a linked setup's fields are left out of the body", () => {
  assert.deepEqual(model.modeByName({ adminMode: true, allowBash: true, autoMode: false, model: "x" }), { autoMode: false, model: "x", profile: "admin" });
  assert.deepEqual(model.modeByName({ adminMode: false, allowBash: false, autoMode: true }), { autoMode: true, profile: "worker" });
  assert.deepEqual(model.modeByName({ adminMode: false, allowBash: false }), { profile: "read" });
  assert.deepEqual(
    model.withoutLinkedFields({ engine: "codex", licensePool: "any", model: "m", skills: [], allowNetwork: true }, ["engine", "skills"]),
    { model: "m", allowNetwork: true },
  );
  assert.deepEqual(model.withoutLinkedFields({ engine: "codex" }, undefined), { engine: "codex" });
});

test("the budget, Drive and VPN lines read as the legacy editor wrote them", () => {
  assert.equal(model.budgetText({ month: "2026-12", spentUSD: 1.5, limitUSD: null }), "2026-12 UTC: $1.50 recorded · Unlimited");
  assert.equal(model.budgetText({ month: "2026-12", spentUSD: 12, limitUSD: 10, allowed: false, unpricedRuns: 2 }),
    "2026-12 UTC: $12.00 recorded of $10.00 · New agent runs paused · 2 unpriced run(s); repair pricing to resume");
  assert.equal(model.describeDriveSyncResult(null), "");
  assert.match(model.describeDriveSyncResult({ at: 0, ok: false, summary: "quota" }), /^✗ Sync failed at .*: quota$/);
  assert.match(model.describeDriveSyncResult({ at: 0, ok: true, firstRun: true }), /^✓ Synced at .* \(first full resync\)\.$/);
  assert.equal(model.vpnStatusText({ state: "on", configured: true, allowNetwork: true }), "Connected");
  assert.equal(model.vpnStatusText({ state: "failed", message: "auth failed", configured: true, allowNetwork: true }), "Failed · auth failed");
  assert.equal(model.vpnStatusText({ state: "off", configured: true, allowNetwork: false, missingSecrets: ["VPN_USER"] }),
    "Off · Add in Environment: VPN_USER. · Enable Network and save the channel before starting VPN.");
  assert.equal(model.vpnStatusText({ state: "unconfigured" }), "Not configured · An administrator must import the VPN profile and prepare the channel’s VPN service first.");
});
