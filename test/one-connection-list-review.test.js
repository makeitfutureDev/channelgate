// One list of selected catalog connections per conversation: the follow-ups of its review.
//
// - the channel's own Codex account keeps its own list, but still reports, in the thread and on
//   /status, every entry of the conversation's one list it does not open (no silent loss);
// - every write that folds a record in the retired two-list shape names both old lists in an audit
//   row, not only an audited settings save;
// - the session's /status resolves the list the way a turn does (the thread's additions and the
//   asking person's own grants count), and says nothing in Lean mode;
// - the thread is told once, for the harness that ANSWERED: a Claude Code turn that fails over to
//   Codex posts one notice, and a retry after the cooldown that fails over again posts none;
// - a pinned-harness thread is told about its own harness;
// - selecting a stored entry again through the gateway tool adds the descriptor it lacked;
// - custom MCP connections stay outside the list, on both harnesses.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
// The fake engines: they answer the turns below and every catalog question (`claude mcp list`,
// `codex app-server`), so no real CLI ever runs here.
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_APPROVAL_SECRET = process.env.CG_APPROVAL_SECRET || "one-connection-list-review-secret";

const { connectionKey } = await import("../src/config/connection-list.ts");
const { getDb } = await import("../src/db/index.js");
const store = await import("../src/config/store.js");
const settings = await import("../src/config/settings.js");
const { changeChannelSettings } = await import("../src/config/channel-settings-service.ts");
const { readEvents } = await import("../src/util/logger.js");
const { requireAdapter } = await import("../src/engines/registry.js");
const { CHANNEL_ACCOUNT_LIST_REASON, notInChannelAccountList } = await import("../src/engines/codex-channel.js");
const { CLAUDE_UNAVAILABLE } = await import("../src/engines/claude-mcp.js");
const availability = await import("../src/gateway/connection-availability.ts");
const { buildEngineMcpRuntime } = await import("../src/gateway/run-engine-mcp.js");
const { register: registerChannelAdmin } = await import("../src/mcp/tools/channel-admin.js");
const { ctxFromClaims } = await import("../src/mcp/gateway-server.js");
const { registerTransport, unregisterTransport } = await import("../src/platforms/live.js");

const claudeDocs = { name: "docs", match: { serverName: "docs" }, namespace: "mcp__docs" };
const codexLinear = { id: "linear", name: "linear", kind: "server", serverName: "linear" };
const claudeLinear = { name: "linear", match: { serverName: "linear" }, namespace: "mcp__linear" };
const codexGithub = { id: "github", name: "GitHub", kind: "tool-group", serverName: "codex_apps", toolPrefix: "github" };
const keysOf = (list) => list.map((item) => item.key || connectionKey(item));

// Claude Code's own MCP configuration (the operator's, in the test home), restored afterwards.
const { operatorClaudeConfigDir } = await import("../src/gateway/claude-login.js");
const claudeConfig = path.join(operatorClaudeConfigDir(), ".claude.json");
const claudeConfigBefore = await readFile(claudeConfig, "utf8").catch(() => null);
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
const { invalidateEngineMcps } = await import("../src/gateway/mcp-discovery.js");
async function claudeConfigWith(mcpServers) {
  process.env.CLAUDE_CONFIG_DIR = operatorClaudeConfigDir();
  await mkdir(path.dirname(claudeConfig), { recursive: true });
  await writeFile(claudeConfig, JSON.stringify({ mcpServers }));
  invalidateEngineMcps("claude");
}
after(async () => {
  if (claudeConfigBefore === null) await rm(claudeConfig, { force: true }); else await writeFile(claudeConfig, claudeConfigBefore);
  if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
});

function storeRaw(slug, record) {
  getDb().prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(JSON.stringify(record), slug);
}
function rawOf(slug) {
  return JSON.parse(getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug).data);
}
let counter = 0;
async function conversation(fields = {}, prefix = "C_ONE_LIST_REVIEW") {
  const channelId = `${prefix}_${++counter}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `one-list-review-${counter}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }), ...fields });
  return { channelId, slug: entry.slug };
}
const auditRows = (slug) => readEvents({ limit: 500 })
  .filter((event) => event.event === "channel_meta_changed" && event.slug === slug)
  .map((event) => ({ ...event, ...(typeof event.data === "string" ? JSON.parse(event.data) : event.data || {}) }));

// ── The channel's own Codex account ─────────────────────────────────────────────────────────

test("Codex (channel account) reports every entry of the one list it does not open, by name", async () => {
  const adapter = requireAdapter("codex-channel");
  assert.equal(adapter.mcpMetaKey, "allowedChannelCodexMcps", "it keeps its own list");
  const report = await adapter.resolveOptionalMcpConfig([], { channelId: "C_CHANNEL_ACCOUNT", connectionList: [claudeLinear, codexGithub] });
  assert.deepEqual(report.servers, {});
  assert.deepEqual(keysOf(report.unavailable), ["server:linear", "app:github"]);
  for (const item of report.unavailable) assert.equal(item.reason, CHANNEL_ACCOUNT_LIST_REASON);
  // An entry its own list also selects is that list's to open (the account's own catalog answers
  // for it, as before); only the rest of the one list is reported as not in its list.
  const own = await adapter.resolveOptionalMcpConfig([codexGithub], { channelId: "", connectionList: [claudeLinear, codexGithub] });
  const ownReasons = new Map(own.unavailable.map((item) => [item.key, item.reason]));
  assert.notEqual(ownReasons.get("app:github"), CHANNEL_ACCOUNT_LIST_REASON);
  assert.equal(ownReasons.get("server:linear"), CHANNEL_ACCOUNT_LIST_REASON);
  assert.deepEqual(keysOf(notInChannelAccountList([claudeLinear, codexGithub, codexLinear], [codexGithub])), ["server:linear"], "one entry per connection");
  // Nothing in the one list: nothing to report.
  assert.deepEqual((await adapter.resolveOptionalMcpConfig([], { connectionList: [] })).unavailable, []);
});

test("a run on Codex (channel account) builds its report from the conversation's one list", async () => {
  const target = { meta: { channelId: "C_CHANNEL_ACCOUNT_RUN" } };
  const identity = { channelId: "C_CHANNEL_ACCOUNT_RUN", slug: "channel-account-run", authorId: "U_ONE_LIST", threadKey: "4.000", origin: "slack_foreground" };
  const runtime = await buildEngineMcpRuntime({ ...identity, engine: "codex-channel", target, allowedMcps: [], connectionList: [claudeDocs, codexGithub] });
  assert.deepEqual(keysOf(runtime.unavailableConnections), ["server:docs", "app:github"]);
  assert.ok(!JSON.stringify(runtime.unavailableConnections).includes("://"), "names and reasons only");
});

test("/status on Codex (channel account) names the one list's connections it does not open", async () => {
  const meta = { channelId: "C_CHANNEL_ACCOUNT_STATUS", allowedMcps: [claudeDocs], allowedChannelCodexMcps: [] };
  const line = await availability.conversationConnectionsLine(meta, "codex-channel", { organization: {} });
  assert.match(line, /Codex \(channel account\) cannot open here: docs/);
  assert.ok(line.includes(CHANNEL_ACCOUNT_LIST_REASON));
});

// ── Every write that folds names both old lists ─────────────────────────────────────────────

test("a write outside the audited settings service still names both old lists when it folds them", async () => {
  // A rename, a membership sync, a registration: any partial write.
  const patched = await conversation();
  storeRaw(patched.slug, { ...rawOf(patched.slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  await store.patchChannelMeta(patched.slug, { name: "renamed" });
  assert.equal(Object.hasOwn(rawOf(patched.slug), "allowedCodexMcps"), false, "stored as one list");
  const rows = auditRows(patched.slug);
  assert.equal(rows.length, 1, "one row names the fold");
  const [row] = rows;
  assert.equal(row.actor, store.CONNECTION_LIST_FOLD_ACTOR);
  assert.equal(row.source, store.CONNECTION_LIST_FOLD_SOURCE);
  assert.deepEqual([...row.keys].sort(), ["allowedCodexMcps", "allowedMcps"], "only the connection lists, never the writer's own change");
  assert.deepEqual(row.changes.allowedCodexMcps, { from: ["GitHub"], to: [] });
  assert.deepEqual(row.changes.allowedMcps, { from: ["docs"], to: ["GitHub", "docs"] });
  // The next write finds nothing to fold and names nothing.
  await store.patchChannelMeta(patched.slug, { name: "renamed again" });
  assert.equal(auditRows(patched.slug).length, 1);

  // A whole-record save the same way.
  const saved = await conversation();
  storeRaw(saved.slug, { ...rawOf(saved.slug), allowedMcps: [], allowedCodexMcps: [codexLinear] });
  await store.saveChannelMeta(saved.slug, { ...(await store.getChannelMeta(saved.slug)), instructions: "unrelated" });
  const [savedRow] = auditRows(saved.slug);
  assert.equal(savedRow?.source, store.CONNECTION_LIST_FOLD_SOURCE);
  assert.deepEqual(savedRow.changes.allowedCodexMcps, { from: ["linear"], to: [] });
});

test("an audited settings save names the fold in its own row, never twice", async () => {
  const { slug, channelId } = await conversation();
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  await changeChannelSettings({ channelId, slug, actor: "U_ONE_LIST_REVIEW", source: "test", patch: { allowBash: true } });
  const rows = auditRows(slug);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].actor, "U_ONE_LIST_REVIEW");
  assert.ok(rows[0].keys.includes("allowedCodexMcps"));
  assert.ok(rows[0].keys.includes("allowBash"));
});

test("a record with an empty retired list or none writes no fold row", async () => {
  const { slug } = await conversation();
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [] });
  await store.patchChannelMeta(slug, { name: "renamed" });
  assert.equal(auditRows(slug).length, 0);
  assert.equal(Object.hasOwn(rawOf(slug), "allowedCodexMcps"), false, "still stored as one list");
});

// ── /status resolves the list the way a turn does ───────────────────────────────────────────

test("the session's /status counts the thread's additions and the asking person's own grants", async () => {
  const meta = { channelId: "C_STATUS_TIERS", allowedMcps: [] };
  const deps = {
    organization: {},
    slug: "status-tiers", threadKey: "5.000", authorId: "U_STATUS_TIERS",
    loadUser: async (id) => (id === "U_STATUS_TIERS" ? { allowedMcps: [codexGithub] } : null),
    loadThreadTier: () => ({ allowedMcps: [codexLinear] }),
    loadThreadLean: async () => false,
  };
  const line = await availability.conversationConnectionsLine(meta, "claude", deps);
  assert.match(line, /GitHub/, "the person's own grant");
  assert.match(line, /linear/, "the thread's own addition");
  assert.ok(line.includes(CLAUDE_UNAVAILABLE.app));
  // Without a session or a person (Slack's channel-level /status): the channel and organization only.
  assert.equal(await availability.conversationConnectionsLine(meta, "claude", { organization: {} }), "");
  // Lean mode opens no connection, so /status names none — for the conversation and for one thread.
  assert.equal(await availability.conversationConnectionsLine({ ...meta, allowedMcps: [codexGithub], cleanMode: true }, "claude", { organization: {} }), "");
  assert.equal(await availability.conversationConnectionsLine(meta, "claude", { ...deps, loadThreadLean: async () => true }), "");
  // A thread whose own settings cannot be read still answers for the conversation's selections.
  const unreadable = await availability.conversationConnectionsLine({ ...meta, allowedMcps: [codexGithub] }, "claude", { ...deps, authorId: "", loadThreadTier: () => { throw new Error("unreadable"); } });
  assert.match(unreadable, /GitHub/);
});

// ── The gateway tool: selecting a stored entry again ────────────────────────────────────────

test("channel_connections action add on a stored entry adds the descriptor it lacked instead of answering nothing new", async (t) => {
  // Claude Code's configuration lists `linear`; the stored entry was picked from Codex's catalog
  // and carries only Codex's part, so Claude Code reports it as "select it again".
  await claudeConfigWith({ linear: { type: "stdio", command: "node", args: ["/workspace/linear.mjs"] } });
  // The catalog is `claude mcp list`: a stand-in that lists `linear` answers it (the fake engine
  // lists nothing).
  const bin = path.join(scratch, "one-list-reselect-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, "claude"), "#!/bin/sh\n[ \"$1 $2\" = \"mcp list\" ] && echo 'linear: node /workspace/linear.mjs - ✓ Connected'\nexit 0\n");
  await chmod(path.join(bin, "claude"), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previousPath || ""}`;
  invalidateEngineMcps("claude");
  t.after(() => { process.env.PATH = previousPath; invalidateEngineMcps("claude"); });
  const admin = "U_ONE_LIST_RESELECT";
  await store.setUser(admin, { name: "Reselect Admin", isAdmin: true, approved: true });
  const { channelId, slug } = await conversation({ allowedMcps: [codexLinear] });
  const before = await availability.unavailableConnections("claude", [codexLinear]);
  assert.deepEqual(before.map((item) => item.reason), [CLAUDE_UNAVAILABLE.unrecorded]);
  const tools = new Map();
  const ctx = ctxFromClaims({ channelId, slug, authorId: admin, threadKey: "8.000", principalTrusted: true, engine: "claude" });
  registerChannelAdmin({ registerTool: (name, _definition, handler) => tools.set(name, handler) }, ctx);
  const textOf = (result) => result.content.map((part) => part.text).join("\n");
  const result = textOf(await tools.get("channel_connections")({ action: "add", names: ["linear"] }));
  assert.match(result, /Allowed: \(nothing new\)/, "no second entry");
  assert.match(result, /Selected again for every harness that can open it: linear/);
  const stored = rawOf(slug).allowedMcps;
  assert.equal(stored.length, 1, "still one entry, in place");
  assert.equal(stored[0].kind, "server", "Codex's part is kept");
  assert.deepEqual(stored[0].match, { serverName: "linear" }, "Claude Code's part is added");
  assert.deepEqual(await availability.unavailableConnections("claude", stored), [], "Claude Code opens it now");
  // Selecting it once more changes nothing.
  assert.match(textOf(await tools.get("channel_connections")({ action: "add", names: ["linear"] })), /Allowed: \(nothing new\)\nActive/);
  assert.deepEqual(rawOf(slug).allowedMcps, stored);
  assert.match(CLAUDE_UNAVAILABLE.unrecorded, /remove it, then add it/, "the doors' own wording for the same step");
});

// ── Custom MCP connections stay outside the list ────────────────────────────────────────────

test("custom MCP connections reach both harnesses whatever the one list holds, and never its report", async () => {
  const identity = { channelId: "C_ONE_LIST_CUSTOM", slug: "one-list-custom", authorId: "U_ONE_LIST", threadKey: "6.000", origin: "slack_foreground" };
  const customMcps = { "custom-tracker": { url: "https://tracker.example.com/mcp", token: "custom-token-fixture" } };
  for (const engine of ["claude", "codex"]) {
    for (const list of [[], [codexGithub, claudeLinear]]) {
      const runtime = await buildEngineMcpRuntime({ ...identity, engine, allowedMcps: list, customMcps });
      const servers = JSON.parse(runtime.mcpConfigJson).mcpServers;
      assert.ok(servers["custom-tracker"], `${engine}: the custom connection is there`);
      assert.ok(!runtime.mcpConfigJson.includes("custom-token-fixture"), `${engine}: never its token`);
      assert.ok(!keysOf(runtime.unavailableConnections).some((key) => key.includes("custom")), `${engine}: never in the availability report`);
    }
    const lean = await buildEngineMcpRuntime({ ...identity, engine, clean: true, allowedMcps: [codexGithub], customMcps });
    assert.deepEqual(JSON.parse(lean.mcpConfigJson), { mcpServers: {} }, `${engine}: Lean injects none`);
  }
});

// ── Turns: a failover and a pinned thread, through runMessage ───────────────────────────────

const { useFakeRuntime } = await import("./runtime-fake.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { setThreadEngine } = await import("../src/gateway/thread-engine.js");

const posts = [];
const connector = {
  platform: "slack",
  capabilities: { ephemeral: true, richCards: "block-kit", mentionSyntax: "inline-id" },
  ready: () => true,
  threadFor: (threadKey) => threadKey,
  post: async (payload) => { posts.push(payload); return { messageId: `m${posts.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey }; },
};
after(async () => {
  unregisterTransport("slack");
  await useFakeRuntime(null);
});

async function postsIn(threadKey, { atLeast = 0, waitMs = 1500 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const found = posts.filter((post) => post.threadKey === threadKey);
    if (found.length > atLeast || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function turnSetup(channelId) {
  // Claude Code has `docs` configured; neither harness has the GitHub app, and the fake Codex
  // configures nothing. So Claude Code cannot open {GitHub} and Codex cannot open {docs, GitHub}.
  await claudeConfigWith({ docs: { type: "stdio", command: "node", args: ["/workspace/docs.mjs"] } });
  await useFakeRuntime();
  registerTransport("slack", { getConnector: () => connector });
  settings.saveSettings({ engine: "claude", codexFallback: true, engineFallback: true, agentMemory: false, memoryReviewEvery: 0, composioMode: "personal" });
  await store.setUser("U_ONE_LIST_TURN", { name: "Turn fixture", approved: true, isAdmin: false });
  const entry = await store.upsertChannelEntry(channelId, { name: channelId.toLowerCase(), type: "channel" });
  await store.saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", engine: "claude", memory: false, allowNetwork: false, allowedMcps: [claudeDocs, codexGithub] });
  return entry;
}

test("a Claude Code turn taken over by Codex tells the thread once, for Codex; a retry after the cooldown tells nothing new", async () => {
  const entry = await turnSetup("C_ONE_LIST_FAILOVER");
  resetEngineCooldowns();
  const input = {
    channelId: "C_ONE_LIST_FAILOVER", authorId: "U_ONE_LIST_TURN", threadKey: "1950.100", origin: "slack_foreground",
    preferCold: true, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE", getFallbackContext: async () => "Conversation context\n\n",
  };
  const first = await runMessage(input);
  assert.equal(first.engine, "codex", "Codex answered");
  const told = await postsIn("1950.100");
  assert.equal(told.length, 1, "one notice, not one per harness tried");
  assert.match(told[0].text, /^ℹ️ Codex can't open 2 of this conversation's selected connections/);
  assert.match(told[0].text, /docs/);
  assert.match(told[0].text, /GitHub/);
  assert.doesNotMatch(told[0].text, /Claude/, "the harness that never answered is not reported");
  assert.doesNotMatch(told[0].text, /\/workspace|:\/\//, "names and reasons only");
  // The cooldown expires and Claude Code is retried; it fails again and Codex takes over again.
  resetEngineCooldowns();
  const second = await runMessage({ ...input, text: "CLAUDE_STUB_LIMIT_FAIL_SAFE again" });
  assert.equal(second.engine, "codex");
  assert.equal((await postsIn("1950.100", { atLeast: 1, waitMs: 500 })).length, 1, "the same set is not told again");
  void entry;
});

test("a thread pinned to Codex is told about Codex, and a thread on Claude Code about Claude Code", async () => {
  const entry = await turnSetup("C_ONE_LIST_PINNED");
  resetEngineCooldowns();
  await setThreadEngine(entry.slug, "1950.200", "codex");
  const base = { channelId: "C_ONE_LIST_PINNED", authorId: "U_ONE_LIST_TURN", origin: "slack_foreground", preferCold: true, text: "hello" };
  const pinned = await runMessage({ ...base, threadKey: "1950.200" });
  assert.equal(pinned.engine, "codex");
  const pinnedTold = await postsIn("1950.200");
  assert.equal(pinnedTold.length, 1);
  assert.match(pinnedTold[0].text, /^ℹ️ Codex can't open 2/);
  const onClaude = await runMessage({ ...base, threadKey: "1950.300" });
  assert.equal(onClaude.engine, "claude");
  const claudeTold = await postsIn("1950.300");
  assert.equal(claudeTold.length, 1);
  assert.match(claudeTold[0].text, /^ℹ️ Claude can't open one of this conversation's selected connections in this thread: GitHub/);
  // The next turn in each thread, on the same harness, is told nothing.
  await runMessage({ ...base, threadKey: "1950.200", text: "again" });
  await runMessage({ ...base, threadKey: "1950.300", text: "again" });
  assert.equal((await postsIn("1950.200", { atLeast: 1, waitMs: 400 })).length, 1);
  assert.equal((await postsIn("1950.300", { atLeast: 1, waitMs: 400 })).length, 1);
});
