// One list of selected catalog connections per conversation, whichever harness runs.
//
// A conversation, a template, a person's grants and the organization defaults used to keep one
// list per harness (`allowedMcps` for Claude Code, `allowedCodexMcps` for Codex); a failover or a
// harness switch silently read the other list. These tests pin the one list down: how records in
// the retired shape read and are rewritten, the audit row that names both old lists, each
// adapter's report of what it cannot open, the one notice a thread gets, the doors, a Claude to
// Codex failover, a pinned-harness thread, and the behaviour that must not move (Lean mode, the
// Composio identities, the Make toolbox).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import express from "express";
import { ensureTestEnv } from "./helpers.js";

const scratch = ensureTestEnv();
// The fake engines answer every catalog question (`claude mcp list`, `codex app-server`), so no
// real CLI on the host runs here.
process.env.PATH = `${path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.CG_APPROVAL_SECRET = process.env.CG_APPROVAL_SECRET || "one-connection-list-signing-secret";

const {
  CONNECTION_LIST_KEY, connectionKey, connectionListOf, unionConnectionLists, withOneConnectionList, retiredConnectionLists,
} = await import("../src/config/connection-list.ts");
const { foldRetiredConnectionLists, stripDeadFields } = await import("../src/config/dead-fields.js");
const { getDb } = await import("../src/db/index.js");
const store = await import("../src/config/store.js");
const settings = await import("../src/config/settings.js");
const { changeChannelSettings } = await import("../src/config/channel-settings-service.ts");
const { readEvents } = await import("../src/util/logger.js");
const { resolveAccessGrants } = await import("../src/gateway/access-grants.js");
const { workspaceProjection } = await import("../src/config/workspace-links.js");
const { resolveClaudeMcpConfig } = await import("../src/engines/claude-mcp.js");
const { codexMcpPolicyFor, CODEX_UNAVAILABLE } = await import("../src/gateway/mcp-discovery.js");
const { CLAUDE_UNAVAILABLE } = await import("../src/engines/claude-mcp.js");
const { requireAdapter } = await import("../src/engines/registry.js");
const availability = await import("../src/gateway/connection-availability.ts");
const notice = await import("../src/gateway/connection-notice.ts");
const noticeStore = await import("../src/gateway/connection-notice-store.ts");
const selection = await import("../src/gateway/connection-selection.ts");
const { buildEngineMcpRuntime } = await import("../src/gateway/run-engine-mcp.js");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { cleanAccessGrants, connectionListFromBody } = await import("../src/web/routes/helpers.js");
const { createAdminRouter } = await import("../src/web/routes/admin.js");
const { register: registerChannelAdmin } = await import("../src/mcp/tools/channel-admin.js");
const { ctxFromClaims } = await import("../src/mcp/gateway-server.js");

// Fixtures: the shape a Claude Code pick stores (the pinned part) and the shape a Codex pick
// stores (the runtime part), for a server both list, a server only one lists, and a Codex app.
const claudeLinear = { name: "linear", match: { serverName: "linear" }, namespace: "mcp__linear" };
const codexLinear = { id: "linear", name: "linear", kind: "server", serverName: "linear" };
const claudeDocs = { name: "docs", match: { serverName: "docs" }, namespace: "mcp__docs" };
const codexGithub = { id: "github", name: "GitHub", kind: "tool-group", serverName: "codex_apps", toolPrefix: "github" };
const keysOf = (list) => list.map(connectionKey);

// A raw write, the way a record written before this change sits in the database.
function storeRaw(slug, record) {
  getDb().prepare("UPDATE channel_meta SET data = ? WHERE slug = ?").run(JSON.stringify(record), slug);
}
function rawOf(slug) {
  return JSON.parse(getDb().prepare("SELECT data FROM channel_meta WHERE slug = ?").get(slug).data);
}
let counter = 0;
async function conversation(fields = {}) {
  const channelId = `C_ONE_LIST_${++counter}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `one-list-${counter}`, type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }), ...fields });
  return { channelId, slug: entry.slug };
}

// ── Old-shape records ───────────────────────────────────────────────────────────────────────

test("a record in the retired shape reads as one list: only Claude's, only Codex's, both equal, both different, neither", () => {
  const cases = [
    ["only the Claude list", { allowedMcps: [claudeDocs] }, ["server:docs"]],
    ["only the Codex list", { allowedCodexMcps: [codexGithub] }, ["app:github"]],
    ["both lists naming the same server", { allowedMcps: [claudeLinear], allowedCodexMcps: [codexLinear] }, ["server:linear"]],
    ["both lists, different entries", { allowedMcps: [claudeDocs, claudeLinear], allowedCodexMcps: [codexGithub, codexLinear] }, ["server:docs", "server:linear", "app:github"]],
    ["neither list", {}, []],
  ];
  for (const [label, record, keys] of cases) {
    const folded = withOneConnectionList({ engine: "claude", ...record });
    assert.deepEqual(keysOf(folded[CONNECTION_LIST_KEY] || []), keys, label);
    assert.equal(Object.hasOwn(folded, "allowedCodexMcps"), false, `${label}: the retired list is gone after the fold`);
    assert.deepEqual(keysOf(connectionListOf(record)), keys, `${label}: connectionListOf agrees`);
  }
  // One server in both lists is ONE entry carrying both descriptors: Claude reads its pinned
  // part, Codex its runtime part.
  const both = withOneConnectionList({ allowedMcps: [claudeLinear], allowedCodexMcps: [codexLinear] }).allowedMcps;
  assert.equal(both.length, 1);
  assert.deepEqual(both[0].match, { serverName: "linear" });
  assert.equal(both[0].kind, "server");
  // A record without the retired key is handed back untouched.
  const plain = { allowedMcps: [claudeDocs] };
  assert.equal(withOneConnectionList(plain), plain);
  // The union is stable: the Claude list first, then what only the Codex list had, in its order.
  assert.deepEqual(keysOf(unionConnectionLists([claudeDocs], [codexGithub, codexLinear], [claudeLinear])), ["server:docs", "app:github", "server:linear"]);
  assert.deepEqual(retiredConnectionLists({ allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] }), { allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  assert.equal(retiredConnectionLists({ allowedMcps: [claudeDocs] }), null);
});

test("stored conversations in the retired shape read as one list and are rewritten as one list on the next write", async () => {
  const { slug } = await conversation();
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub, codexLinear] });
  const read = await store.getChannelMeta(slug);
  assert.deepEqual(keysOf(read.allowedMcps), ["server:docs", "app:github", "server:linear"]);
  assert.equal(Object.hasOwn(read, "allowedCodexMcps"), false);
  // Reading rewrites nothing; the next write stores one list.
  assert.ok(Object.hasOwn(rawOf(slug), "allowedCodexMcps"));
  await store.patchChannelMeta(slug, { instructions: "unrelated" });
  const raw = rawOf(slug);
  assert.equal(Object.hasOwn(raw, "allowedCodexMcps"), false);
  assert.deepEqual(keysOf(raw.allowedMcps), ["server:docs", "app:github", "server:linear"]);
  // A write that replaces the one list is not widened by the retired twin it replaces.
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  await store.patchChannelMeta(slug, { allowedMcps: [claudeDocs] });
  assert.deepEqual(keysOf(rawOf(slug).allowedMcps), ["server:docs"]);
  assert.deepEqual(stripDeadFields({ allowedCodexMcps: [codexGithub] }).allowedMcps.map(connectionKey), ["app:github"]);
});

test("the audit row of the write that folds a record names both old lists", async () => {
  const { slug, channelId } = await conversation();
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  await changeChannelSettings({ channelId, slug, actor: "U_ONE_LIST_AUDIT", source: "test", patch: { allowBash: true } });
  const row = readEvents({ limit: 200 }).find((event) => event.event === "channel_meta_changed" && event.slug === slug);
  assert.ok(row, "the write is audited");
  const detail = typeof row.data === "string" ? JSON.parse(row.data) : row.data || row;
  const keys = detail.keys || row.keys;
  const changes = detail.changes || row.changes;
  assert.ok(keys.includes("allowedMcps"), "the one list is named");
  assert.ok(keys.includes("allowedCodexMcps"), "the retired list is named");
  assert.ok(keys.includes("allowBash"));
  assert.deepEqual(changes.allowedCodexMcps.to, [], "the retired list is gone after the write");
  assert.deepEqual(changes.allowedCodexMcps.from, ["GitHub"], "and the row names what it held");
  assert.deepEqual(changes.allowedMcps, { from: ["docs"], to: ["GitHub", "docs"] }, "the one list now holds what the retired list held");
});

test("templates, organization defaults, personal grants and linked setups read old data as one list", async () => {
  settings.saveSettings({ accessGrants: { skills: [], allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] } });
  const org = settings.getOrgAccessGrants();
  assert.deepEqual(keysOf(org.allowedMcps), ["server:docs", "app:github"]);
  assert.equal(Object.hasOwn(org, "allowedCodexMcps"), false);

  settings.saveSettings({ channelTemplate: { ...settings.getChannelTemplate(), allowedMcps: [claudeLinear], allowedCodexMcps: [codexLinear, codexGithub] } });
  const template = settings.getChannelTemplate();
  assert.deepEqual(keysOf(template.allowedMcps), ["server:linear", "app:github"]);
  assert.equal(Object.hasOwn(template, "allowedCodexMcps"), false);

  const dm = settings.getDmTemplates();
  settings.saveSettings({ dmTemplates: { user: { ...dm.user, allowedMcps: [], allowedCodexMcps: [codexGithub] }, admin: { ...dm.admin, allowedMcps: [claudeDocs] } } });
  assert.deepEqual(keysOf(settings.getDmTemplates().user.allowedMcps), ["app:github"]);
  assert.deepEqual(keysOf(settings.getDmTemplates().admin.allowedMcps), ["server:docs"]);
  assert.equal(Object.hasOwn(settings.getDmTemplates().user, "allowedCodexMcps"), false);

  await store.setUser("U_ONE_LIST_PERSON", { approved: true, allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  const person = await store.getUser("U_ONE_LIST_PERSON");
  assert.deepEqual(keysOf(person.allowedMcps), ["server:docs", "app:github"]);
  assert.equal(Object.hasOwn(person, "allowedCodexMcps"), false);

  // The three tiers union into the run's one list, organization first.
  const effective = resolveAccessGrants({ organization: org, channel: { allowedCodexMcps: [codexLinear] }, user: person });
  assert.deepEqual(keysOf(effective.allowedMcps), ["server:docs", "app:github", "server:linear"]);
  assert.equal(Object.hasOwn(effective, "allowedCodexMcps"), false);

  // A conversation following another's work folder reads the owner's ONE list (the store folds
  // every row it projects from).
  const owner = foldRetiredConnectionLists({ channelId: "C_OWNER", allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  const follower = { channelId: "C_FOLLOWER", allowedMcps: [] };
  const rows = [{ slug: "owner", meta: owner }, { slug: "follower", meta: follower }];
  const projected = workspaceProjection("follower", follower, rows, () => "/same/folder");
  assert.deepEqual(keysOf(projected.allowedMcps), ["server:docs", "app:github"]);
  assert.equal(Object.hasOwn(projected, "allowedCodexMcps"), false);
  settings.saveSettings({ accessGrants: {} });
});

// ── Each adapter's availability report ──────────────────────────────────────────────────────

test("Claude Code reports which entries of the one list it cannot open, by category", async () => {
  const dir = path.join(scratch, "one-list-claude");
  await mkdir(dir, { recursive: true });
  const configFile = path.join(dir, ".claude.json");
  await writeFile(configFile, JSON.stringify({ mcpServers: {
    docs: { type: "stdio", command: "node", args: ["/workspace/docs.mjs"] },
    linear: { type: "stdio", command: "node", args: ["/workspace/linear.mjs"] },
  } }));
  const report = await resolveClaudeMcpConfig([claudeDocs, codexGithub, codexLinear, { id: "nowhere", name: "nowhere", kind: "server", serverName: "nowhere" }], { configFile, discoveryCwd: dir });
  assert.deepEqual(Object.keys(report.servers), ["docs"], "the entry picked from Claude's own catalog opens");
  const byKey = Object.fromEntries(report.unavailable.map((item) => [item.key, item.reason]));
  assert.equal(byKey["app:github"], CLAUDE_UNAVAILABLE.app);
  assert.equal(byKey["server:linear"], CLAUDE_UNAVAILABLE.unrecorded, "a Codex pick of a server Claude also lists says to select it again");
  assert.equal(byKey["server:nowhere"], CLAUDE_UNAVAILABLE.absent);
  assert.deepEqual(report.rejected, []);
  assert.ok(!JSON.stringify(report.unavailable).includes("/workspace"), "no definition reaches the report");
});

test("Codex reports which entries of the one list it cannot open, and serves a Claude pick by name", () => {
  const catalog = [
    { id: "docs", kind: "server", serverName: "docs", definition: { transport: "stdio", command: "node", args: ["docs.mjs"] } },
    { id: "linear", kind: "server", serverName: "linear", definition: { transport: "http", url: "https://other.example.test/mcp" } },
    { id: "github", kind: "tool-group", serverName: "codex_apps", connectorIds: ["connector_github"] },
  ];
  const pinnedLinear = { name: "linear", match: { serverUrl: "https://mcp.linear.example.test/mcp" }, namespace: "mcp__linear" };
  const figma = { id: "figma", name: "Figma", kind: "tool-group", serverName: "codex_apps", toolPrefix: "figma" };
  const policy = codexMcpPolicyFor(catalog, [claudeDocs, pinnedLinear, codexGithub, figma, { name: "absent", match: { serverName: "absent" }, namespace: "mcp__absent" }]);
  assert.deepEqual(policy.apps, ["connector_github"]);
  assert.deepEqual(policy.servers.map((server) => [server.name, server.enabled]), [["docs", true], ["linear", false]]);
  const byKey = Object.fromEntries(policy.unavailable.map((item) => [item.key, item.reason]));
  assert.equal(byKey["server:linear"], CODEX_UNAVAILABLE.address, "a pinned address that differs is never opened");
  assert.equal(byKey["app:figma"], CODEX_UNAVAILABLE.appAbsent);
  assert.equal(byKey["server:absent"], CODEX_UNAVAILABLE.absent);
  assert.equal(byKey["server:docs"], undefined);
  assert.equal(byKey["app:github"], undefined);
  assert.ok(!JSON.stringify(policy.unavailable).includes("example.test"), "no address reaches the report");
  // A Claude pick of a stdio server Codex lists over HTTP is refused, not opened over another transport.
  const transport = codexMcpPolicyFor([{ id: "docs", kind: "server", serverName: "docs", definition: { transport: "http", url: "https://docs.example.test" } }], [claudeDocs]);
  assert.equal(transport.unavailable[0].reason, CODEX_UNAVAILABLE.transport);
  assert.equal(transport.servers[0].enabled, false);
});

test("both live adapters answer the resolver contract with an availability report", async () => {
  for (const engine of ["claude", "codex"]) {
    const report = await requireAdapter(engine).resolveOptionalMcpConfig([codexGithub, claudeLinear], {});
    assert.ok(Array.isArray(report.unavailable), `${engine} reports availability`);
    for (const item of report.unavailable) assert.deepEqual(Object.keys(item).sort(), ["key", "name", "reason"]);
    const empty = await requireAdapter(engine).resolveOptionalMcpConfig([], {});
    assert.deepEqual(empty.unavailable, [], `${engine}: nothing selected, nothing to report`);
  }
});

// ── The notice ──────────────────────────────────────────────────────────────────────────────

function noticeHarness() {
  const state = new Map();
  const posts = [];
  let down = false;
  const deps = {
    read: (slug, thread) => (state.has(`${slug}|${thread}`) ? state.get(`${slug}|${thread}`) : null),
    write: (slug, thread, signature) => state.set(`${slug}|${thread}`, signature),
    post: async (input) => { if (down) return false; posts.push(input); return true; },
  };
  return { deps, posts, state, setDown: (value) => { down = value; } };
}
const item = (key, name, reason = "is not set up for Codex on this gateway") => ({ key, name, reason });
const where = { slug: "notice-slug", conversationId: "C_NOTICE", threadKey: "1.000" };

test("the thread is told once, again only when the set changes, and never when everything opens", async () => {
  const h = noticeHarness();
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "claude", unavailable: [] }, h.deps), false);
  assert.equal(h.posts.length, 0, "nothing unavailable: no notice");
  const one = [item("app:github", "GitHub", "is a Codex app, which only Codex can open")];
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "claude", unavailable: one }, h.deps), true);
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "claude", unavailable: one }, h.deps), false, "the same set again: silence");
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].text, /GitHub/);
  assert.match(h.posts[0].text, /stays selected/);
  // A different set (a failover, a harness switch) is said again.
  const two = [item("server:linear", "linear"), ...one];
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "codex", unavailable: two }, h.deps), true);
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[1].text, /2 of this conversation's selected connections/);
  // Moving to a harness that opens everything is remembered as told nothing, so a move back says it again.
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "claude", unavailable: [] }, h.deps), false);
  assert.equal(h.posts.length, 2);
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "codex", unavailable: two }, h.deps), true);
  assert.equal(h.posts.length, 3);
  // A post that did not go through is not remembered: the next turn tries again.
  const other = { ...where, threadKey: "2.000" };
  h.setDown(true);
  assert.equal(await notice.noticeUnavailableConnections({ ...other, engine: "codex", unavailable: one }, h.deps), false);
  h.setDown(false);
  assert.equal(await notice.noticeUnavailableConnections({ ...other, engine: "codex", unavailable: one }, h.deps), true);
  // No thread, no notice; a failing store never fails the turn.
  assert.equal(await notice.noticeUnavailableConnections({ ...where, threadKey: "", engine: "codex", unavailable: one }, h.deps), false);
  assert.equal(await notice.noticeUnavailableConnections({ ...where, engine: "codex", unavailable: one }, { ...h.deps, read: () => { throw new Error("db gone"); } }), false);
});

test("the notice names connections only: no address, no token, no markup", () => {
  const secretName = "billing https://mcp.example.test/rpc?token=sk-live-SECRET <@U123> `x`";
  const text = notice.connectionNoticeText("codex", [item("server:billing", secretName, "uses https://host.example.test/?key=abc credentials")]);
  assert.ok(!text.includes("https://"), text);
  assert.ok(!text.includes("sk-live-SECRET"), text);
  assert.ok(!text.includes("key=abc"), text);
  assert.ok(!text.includes("<@U123>"), text);
  assert.ok(!text.includes("`"), text);
  assert.match(text, /billing/);
  const many = Array.from({ length: 14 }, (_, i) => item(`server:s${i}`, `s${i}`));
  assert.match(notice.connectionNoticeText("claude", many), /and 4 more/);
  assert.equal(notice.unavailableSignature([item("b", "b"), item("a", "a")]), notice.unavailableSignature([item("a", "a"), item("b", "b")]));
});

test("what a thread was told is kept per thread in the database", async () => {
  const { slug } = await conversation();
  assert.equal(noticeStore.readConnectionNoticeState(slug, "1.000"), null);
  noticeStore.writeConnectionNoticeState(slug, "1.000", "app:github");
  noticeStore.writeConnectionNoticeState(slug, "2.000", "");
  assert.equal(noticeStore.readConnectionNoticeState(slug, "1.000"), "app:github");
  assert.equal(noticeStore.readConnectionNoticeState(slug, "2.000"), "");
  noticeStore.writeConnectionNoticeState(slug, "1.000", "server:linear");
  assert.equal(noticeStore.readConnectionNoticeState(slug, "1.000"), "server:linear");
});

// ── A failover and a pinned-harness thread ──────────────────────────────────────────────────

test("Codex's report is built from the same one list as Claude Code's, and a different set is told again", async () => {
  const identity = { channelId: "C_ONE_LIST_FAILOVER", slug: "one-list-failover", authorId: "U_ONE_LIST", threadKey: "5.000", origin: "slack_foreground" };
  const list = [codexGithub, claudeLinear];
  const claude = await buildEngineMcpRuntime({ ...identity, engine: "claude", allowedMcps: list });
  const codex = await buildEngineMcpRuntime({ ...identity, engine: "codex", allowedMcps: list });
  const reported = (runtime) => runtime.unavailableConnections.map((entry) => entry.key).sort();
  assert.deepEqual(reported(claude), ["app:github"], "Claude cannot open the Codex app");
  assert.deepEqual(reported(codex), ["app:github", "server:linear"], "the failover reads the SAME list");
  const h = noticeHarness();
  const at = { slug: identity.slug, conversationId: identity.channelId, threadKey: identity.threadKey };
  assert.equal(await notice.noticeUnavailableConnections({ ...at, engine: "claude", unavailable: claude.unavailableConnections }, h.deps), true);
  assert.equal(await notice.noticeUnavailableConnections({ ...at, engine: "codex", unavailable: codex.unavailableConnections }, h.deps), true, "the takeover's set differs: told again");
  assert.match(h.posts[1].text, /Codex/);
  // A real failover through runMessage, and a real pinned thread, are driven with the fake engines
  // in one-connection-list-review.test.js.
});

test("a thread pinned to another harness is told that harness's set, apart from the conversation's other threads", async () => {
  const { slug, channelId } = await conversation({ allowedMcps: [codexGithub, claudeLinear] });
  const meta = await store.getChannelMeta(slug);
  // /status names the set of the harness the session runs on.
  const claudeLine = await availability.conversationConnectionsLine(meta, "claude", { organization: {} });
  const codexLine = await availability.conversationConnectionsLine(meta, "codex", { organization: {} });
  assert.match(claudeLine, /GitHub/);
  assert.doesNotMatch(claudeLine, /linear \(is not set up for Codex/);
  assert.match(codexLine, /linear/);
  assert.match(sessionCommandReplyText({ kind: "status", selection: "Codex", model: "", effort: "", jobs: 0, connections: codexLine }), /linear/);
  assert.doesNotMatch(sessionCommandReplyText({ kind: "status", selection: "Codex", model: "", effort: "", jobs: 0 }), /Connections/);
  // Two threads of one conversation, one pinned to Codex: each is told its own harness's set,
  // through the real per-thread store.
  const posts = [];
  const deps = { post: async (input) => { posts.push(input); return true; } };
  const claudeSet = await availability.unavailableConnections("claude", meta.allowedMcps);
  const codexSet = await availability.unavailableConnections("codex", meta.allowedMcps);
  assert.equal(await notice.noticeUnavailableConnections({ slug, conversationId: channelId, threadKey: "10.000", engine: "claude", unavailable: claudeSet }, deps), true);
  assert.equal(await notice.noticeUnavailableConnections({ slug, conversationId: channelId, threadKey: "11.000", engine: "codex", unavailable: codexSet }, deps), true);
  assert.equal(await notice.noticeUnavailableConnections({ slug, conversationId: channelId, threadKey: "11.000", engine: "codex", unavailable: codexSet }, deps), false, "the pinned thread is not told twice");
  assert.equal(await notice.noticeUnavailableConnections({ slug, conversationId: channelId, threadKey: "10.000", engine: "claude", unavailable: claudeSet }, deps), false);
  assert.equal(posts.length, 2);
  assert.equal(posts[1].threadKey, "11.000");
});

// ── The doors ───────────────────────────────────────────────────────────────────────────────

test("a door offers one list, maps a stale per-harness card onto it and keys entries by connection", async () => {
  const choices = selection.connectionListChoices({ channelId: "C_DOOR" });
  assert.deepEqual(choices.map((choice) => choice.id), ["connections"]);
  assert.equal(choices[0].field, "allowedMcps");
  for (const stale of ["claude", "codex", ""]) assert.equal(selection.connectionListChoice({}, stale)?.id, "connections", `card naming "${stale}"`);
  assert.equal(selection.connectionListChoice({}, "not-a-list"), null);
  const one = selection.oneConnectionList();
  assert.equal(selection.selectionKeyFor(one, codexGithub), "app:github");
  assert.equal(selection.selectionKeyFor(one, claudeLinear), selection.selectionKeyFor(one, codexLinear), "both descriptors of one server are one row");
  const after = selection.listAfterToggle([claudeDocs, codexGithub], one, "app:github", { activate: false });
  assert.deepEqual(keysOf(after), ["server:docs"]);
  assert.deepEqual(keysOf(selection.listAfterToggle(after, one, "server:linear", { activate: true, selection: claudeLinear })), ["server:docs", "server:linear"]);
  assert.deepEqual(selection.selectedNames([claudeDocs, codexGithub]), ["docs", "GitHub"]);
});

test("door rows unite the harness catalogs and say beside each entry which harness cannot open it", async () => {
  const claudeCatalog = [{ name: "linear", match: { serverName: "linear" }, namespace: "mcp__linear", connected: true }];
  const codexCatalog = [
    { id: "github", name: "GitHub", kind: "tool-group", serverName: "codex_apps", toolPrefix: "github", connected: true },
    { id: "linear", name: "linear", kind: "server", serverName: "linear", connected: true },
  ];
  const deps = {
    harnesses: ["claude", "codex"],
    discover: async (harness) => (harness === "claude" ? claudeCatalog : codexCatalog),
    ask: async (harness, list) => (harness === "claude"
      ? list.filter((entry) => connectionKey(entry) === "app:github").map((entry) => item(connectionKey(entry), "GitHub", "is a Codex app, which only Codex can open"))
      : []),
  };
  const rows = await selection.connectionListRows({ allowedMcps: [codexGithub] }, selection.oneConnectionList(), { organization: { allowedMcps: [] } }, deps);
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));
  assert.deepEqual(Object.keys(byKey).sort(), ["app:github", "server:linear"], "one row per connection across both catalogs");
  assert.equal(byKey["app:github"].direct, true);
  assert.match(byKey["app:github"].note, /Not available on Claude Code: is a Codex app/);
  assert.equal(byKey["server:linear"].note, "", "a server both harnesses open has no note");
  // Selecting the shared server stores both descriptors, so both harnesses open it.
  assert.deepEqual(byKey["server:linear"].selection.match, { serverName: "linear" });
  assert.equal(byKey["server:linear"].selection.kind, "server");
  // A shared card lists only what is stored, never the gateway's catalog.
  const shared = await selection.connectionListRows({ allowedMcps: [codexGithub] }, selection.oneConnectionList(), { catalog: false }, deps);
  assert.deepEqual(shared.map((row) => row.key), ["app:github"]);
  // What a door stores is re-read from the live catalog, and a row nothing opens is refused.
  assert.equal((await selection.selectionForKey({}, selection.oneConnectionList(), "server:linear", deps)).name, "linear");
  await assert.rejects(selection.selectionForKey({}, selection.oneConnectionList(), "server:not-listed", deps), /no longer available/);
});

test("a write may add only what some harness opens; entries already stored are left alone", async () => {
  const one = selection.oneConnectionList();
  const nowhere = { name: "nowhere", match: { serverName: "nowhere" }, namespace: "mcp__nowhere" };
  await assert.rejects(selection.assertNewConnectionSelections(one, [nowhere], []), /nowhere/);
  await assert.doesNotReject(selection.assertNewConnectionSelections(one, [nowhere], [{ namespace: "mcp__nowhere", match: { serverName: "nowhere" }, name: "nowhere" }]), "key order is not a change");
  await assert.rejects(selection.assertNewConnectionSelections(one, [{ name: "" }], []), /not a catalog entry/);
  // Adding a second harness's descriptor to a stored entry is a new selection, checked like one.
  await assert.rejects(selection.assertNewConnectionSelections(one, [{ ...nowhere, id: "nowhere", kind: "server", serverName: "nowhere" }], [nowhere]));
});

test("the admin dashboard reads and writes one list, and a stale page's per-harness list joins it", async () => {
  // The body helper: the one list, plus a stale page's `allowedCodexMcps`, each descriptor shape-checked.
  assert.deepEqual(keysOf(connectionListFromBody({ allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] })), ["server:docs", "app:github"]);
  assert.equal(connectionListFromBody({ skills: [] }), null, "a body that does not touch the list changes nothing");
  assert.deepEqual(connectionListFromBody({ allowedMcps: [{ name: "bad", match: { unexpected: true }, namespace: "x" }, { id: "x", kind: "nope" }] }), []);
  assert.deepEqual(keysOf(cleanAccessGrants({ allowedCodexMcps: [codexGithub] }).allowedMcps), ["app:github"]);

  const { channelId, slug } = await conversation({ allowedMcps: [claudeDocs, codexGithub] });
  const app = express();
  app.use(express.json());
  app.use(createAdminRouter({ slack: { snapshot: () => ({ connected: false }) } }));
  const server = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = (body) => fetch(`${base}/channels/${channelId}/meta`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // A page loaded before the change sends both lists of what is stored: saved as one list.
  const stale = await put({ allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  assert.equal(stale.status, 200, await stale.text());
  const raw = rawOf(slug);
  assert.deepEqual(keysOf(raw.allowedMcps), ["server:docs", "app:github"]);
  assert.equal(Object.hasOwn(raw, "allowedCodexMcps"), false);
  // Removing from the one list removes for every harness.
  assert.equal((await put({ allowedMcps: [codexGithub] })).status, 200);
  assert.deepEqual(keysOf(rawOf(slug).allowedMcps), ["app:github"]);
  // A new entry no harness opens is refused, through either key.
  const refused = await put({ allowedMcps: [codexGithub], allowedCodexMcps: [{ id: "ghost", name: "ghost", kind: "server", serverName: "ghost" }] });
  assert.equal(refused.status, 400);
  assert.deepEqual(keysOf(rawOf(slug).allowedMcps), ["app:github"]);
  // The one list's catalog.
  const catalog = await fetch(`${base}/mcp/available?engine=connections`);
  assert.equal(catalog.status, 200);
  const body = await catalog.json();
  assert.equal(body.engine, "connections");
  assert.ok(Array.isArray(body.servers));
});

test("the gateway tools list and remove from the one list whichever harness runs", async () => {
  const admin = "U_ONE_LIST_TOOLS";
  await store.setUser(admin, { name: "Tools Admin", isAdmin: true, approved: true });
  const { channelId, slug } = await conversation();
  storeRaw(slug, { ...rawOf(slug), allowedMcps: [claudeDocs], allowedCodexMcps: [codexGithub] });
  const toolsFor = (engine) => {
    const tools = new Map();
    const ctx = ctxFromClaims({ channelId, slug, authorId: admin, threadKey: "7.000", principalTrusted: true, engine });
    registerChannelAdmin({ registerTool: (name, _definition, handler) => tools.set(name, handler) }, ctx);
    return tools;
  };
  const textOf = (result) => result.content.map((part) => part.text).join("\n");
  for (const engine of ["claude", "codex"]) {
    const listed = textOf(await toolsFor(engine).get("channel_connections")({ action: "list" }));
    assert.match(listed, /docs, GitHub/, `${engine} sees the one list`);
    assert.match(listed, /one list for every harness/);
  }
  // The parameter (`names`) is as before; removal applies to every harness.
  const removed = textOf(await toolsFor("codex").get("channel_connections")({ action: "remove", names: ["docs"] }));
  assert.match(removed, /Removed 1/);
  assert.deepEqual(keysOf(rawOf(slug).allowedMcps), ["app:github"]);
  assert.equal(Object.hasOwn(rawOf(slug), "allowedCodexMcps"), false);
  assert.match(textOf(await toolsFor("claude").get("channel_connections")({ action: "list" })), /GitHub/);
});

// ── What must not move ──────────────────────────────────────────────────────────────────────

test("Lean mode, the Composio identities and the Make toolbox behave exactly as before", async () => {
  const list = [codexGithub, claudeLinear];
  for (const engine of ["claude", "codex"]) {
    const lean = await buildEngineMcpRuntime({ clean: true, engine, allowedMcps: list });
    assert.deepEqual(JSON.parse(lean.mcpConfigJson), { mcpServers: {} }, `${engine}: Lean injects nothing`);
    assert.deepEqual(lean.unavailableConnections, [], `${engine}: Lean reports nothing, so no notice`);
  }
  const identity = { channelId: "C_ONE_LIST_PIN", slug: "one-list-pin", authorId: "U_ONE_LIST", threadKey: "9.000", origin: "slack_foreground" };
  for (const engine of ["claude", "codex"]) {
    const both = await buildEngineMcpRuntime({ ...identity, engine, allowedMcps: list, composioUserToken: "ck_user_fixture", composioToken: "ck_agent_fixture", makeToolboxUrl: "https://eu1.make.com/mcp/server/fixture", makeToolboxKey: "make-fixture" });
    const servers = JSON.parse(both.mcpConfigJson).mcpServers;
    assert.ok(servers["composio-user"], `${engine}: the author's own Composio identity`);
    assert.ok(servers["composio-agent"], `${engine}: the channel's own Composio identity`);
    assert.ok(servers["make-toolbox"], `${engine}: the Make toolbox`);
    assert.ok(!JSON.stringify(both.unavailableConnections).match(/composio|make-toolbox/), "built-in identities are never part of the availability report");
    // A direct message gets no channel token, so no composio-agent, whatever the list holds.
    const dm = await buildEngineMcpRuntime({ ...identity, engine, allowedMcps: list, composioUserToken: "ck_user_fixture" });
    const dmServers = JSON.parse(dm.mcpConfigJson).mcpServers;
    assert.ok(dmServers["composio-user"]);
    assert.equal(dmServers["composio-agent"], undefined);
    assert.ok(!dm.mcpConfigJson.includes("ck_user_fixture"), "no token in the config");
  }
});
