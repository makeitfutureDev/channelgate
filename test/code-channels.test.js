// Slack code channels (src/gateway/code-channels.js, src/slack/code-channels.js,
// src/mcp/tools/code-channels.js, the pipeline/session seams): a code channel is a CHILD of the
// channel it was opened from — the origin's folder, policy, secrets and skills, re-projected on
// every read — with one channel-wide session, top-level replies, a task branch in a worktree when
// the folder is a repository, and Slack's agents.conversations.* lifecycle behind a human click.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const core = await import("../src/gateway/code-channels.js");
const slackCc = await import("../src/slack/code-channels.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta, patchChannelMeta, getChannelEntry } = await import("../src/config/store.js");
const { workspaceFolder } = await import("../src/config/paths.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc, DAEMON_IPC_KINDS } = await import("../src/mcp/gateway-server.js");
const { setAgentSessionStatus, renameAgentSession, resetAgentSessionsMode, stoppedSessionTarget } = await import("../src/slack/agent-sessions.js");
const { registerAgentInterfaceHandlers } = await import("../src/slack/agent-interface.js");
const { setAssistantStatus } = await import("../src/slack/progress.js");
const { capabilitiesFor, platformSupports } = await import("../src/platforms/registry.js");
const { resolvedGuideFiles } = await import("../src/gateway/guide.js");
const { GATEWAY_TOOL_NAMES } = await import("../src/gateway/mcp-catalog.js");

const REQUESTER = "U_CC_REQ";
const ADMIN = "U_CC_ADMIN";
const ORIGIN = "C_CC_ORIGIN";
const CODE = "C_CC_CODE";
let originSlug;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "# origin\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
}

// A fake Slack Web API: records every call, answers like Slack, and can be told to refuse.
function fakeSlack({ refuse = {} } = {}) {
  const calls = [];
  const api = async (method, payload) => {
    calls.push([method, payload]);
    if (refuse[method]) throw Object.assign(new Error(slackCc.describeCodeChannelError(refuse[method], method)), { code: refuse[method] });
    if (method === "agents.conversations.create") return { ok: true, channel_id: CODE };
    if (method === "conversations.info") return { ok: true, channel: { id: CODE, name: "code-task", is_private: false, properties: { record_channel: { record_type: "agent_channel" } } } };
    if (method === "agents.conversations.setView") return { ok: true, channel_id: CODE, view_id: "Ct1", content_version: calls.filter(([m]) => m === "agents.conversations.setView").length };
    if (method === "chat.postMessage") return { ok: true, ts: "1700000100.000001" };
    return { ok: true };
  };
  return { api, calls, of: (method) => calls.filter(([m]) => m === method).map(([, p]) => p) };
}

test.before(async () => {
  await setUser(REQUESTER, { name: "Requester", approved: true, isAdmin: false });
  await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
  const entry = await upsertChannelEntry(ORIGIN, { name: "#cc-origin", type: "channel", isDM: false, platform: "slack" });
  originSlug = entry.slug;
  await saveChannelMeta(originSlug, {
    channelId: ORIGIN, name: "#cc-origin", type: "channel", isDM: false, platform: "slack",
    access: "approved", allowedUsers: [REQUESTER], skills: ["origin-skill"], allowBash: true, allowNetwork: true,
    env: { ORIGIN_TOKEN: { value: "sekrit-origin", provider: "github", setBy: ADMIN, setAt: "2026-01-01T00:00:00Z" } },
  });
  initRepo(workspaceFolder(originSlug, "slack"));
});

// ── the platform-neutral core ───────────────────────────────────────────────────────────────

test("a code channel is one session with top-level replies, or the thread the person used", () => {
  assert.deepEqual(core.codeChannelReplyTarget({ ts: "1.1" }), { threadKey: core.CODE_CHANNEL_SESSION_KEY, replyTs: "" });
  assert.deepEqual(core.codeChannelReplyTarget({ ts: "1.2", thread_ts: "1.1" }), { threadKey: core.CODE_CHANNEL_SESSION_KEY, replyTs: "1.1" });
  assert.deepEqual(core.codeChannelReplyTarget({ ts: "1.2", thread_ts: "garbage" }), { threadKey: core.CODE_CHANNEL_SESSION_KEY, replyTs: "" });
  assert.equal(core.CODE_CHANNEL_SESSION_KEY.includes("."), false, "the key must never look like a Slack ts");
});

test("the mode follows the folder: a repository gets a worktree, anything else works in place, the requester may force either", (t) => {
  const repo = workspaceFolder(originSlug, "slack");
  const plain = path.join(path.dirname(repo), "cc-plain");
  mkdirSync(plain, { recursive: true });
  assert.equal(core.decideCodeChannelMode(repo, "auto").mode, "worktree");
  assert.equal(core.decideCodeChannelMode(repo, "in_place").mode, "in_place");
  assert.equal(core.decideCodeChannelMode(repo, "branch").mode, "worktree");
  assert.equal(core.decideCodeChannelMode(plain, "auto").mode, "in_place");
  const forced = core.decideCodeChannelMode(plain, "worktree");
  assert.equal(forced.mode, "in_place");
  assert.match(forced.note, /not a git repository/);
  assert.equal(core.normalizeCodeChannelMode("in-place"), "in_place");
  assert.equal(core.normalizeCodeChannelMode("nonsense"), "auto");
});

test("inherited meta is the origin's policy with the code channel's own identity and the origin's folder", async () => {
  const originMeta = await getChannelMeta(originSlug);
  const own = { channelId: CODE, name: "#code-task", type: "channel", platform: "slack", codeChannel: { originSlug, originChannelId: ORIGIN } };
  const meta = core.inheritedCodeChannelMeta({ ...originMeta, dmUserId: "U_PEER", isDM: true, template: "user" }, own);
  assert.equal(meta.channelId, CODE);
  assert.equal(meta.name, "#code-task");
  assert.equal(meta.isDM, false);
  assert.equal(meta.template, "");
  assert.equal("dmUserId" in meta, false);
  assert.deepEqual(meta.skills, ["origin-skill"]);
  assert.deepEqual(meta.allowedUsers, [REQUESTER]);
  assert.equal(meta.env.ORIGIN_TOKEN.value, "sekrit-origin", "secrets are the origin's");
  assert.equal(meta.workDir, effectiveWorkDir(originSlug, originMeta), "the same host folder is mounted");
  assert.equal(core.isCodeChannelMeta(meta), true);
  assert.equal(core.isCodeChannelMeta(originMeta), false);
  assert.equal(core.codeChannelPreamble(originMeta), "");
});

test("the worktree is created on a task branch from the checkout's base, with a suffix when the branch name is taken", async () => {
  const repo = workspaceFolder(originSlug, "slack");
  git(repo, "branch", "code/taken");
  const taken = await core.prepareCodeChannelWorktree({ root: repo, slug: "taken" });
  assert.equal(taken.ok, true, taken.error);
  assert.equal(taken.branch, "code/taken-2");
  assert.equal(taken.worktree, path.join(repo, ".worktrees", "taken"));
  assert.ok(existsSync(path.join(taken.worktree, "README.md")));
  assert.match(readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\.worktrees\/$/m);
  const again = await core.prepareCodeChannelWorktree({ root: repo, slug: "taken" });
  assert.equal(again.ok, false, "an existing worktree path is final, never clobbered");
  const notRepo = await core.prepareCodeChannelWorktree({ root: path.join(path.dirname(repo), "cc-plain"), slug: "x" });
  assert.equal(notRepo.ok, false);
  assert.match(notRepo.error, /not a git repository/);
});

test("the diff covers committed and uncommitted tracked work and leaves out the gateway's managed instruction block", async () => {
  const repo = workspaceFolder(originSlug, "slack");
  const made = await core.prepareCodeChannelWorktree({ root: repo, slug: "diffy" });
  assert.equal(made.ok, true, made.error);
  const wt = made.worktree;
  let empty = await core.computeCodeChannelDiff({ worktree: wt, baseRef: made.baseRef, branch: made.branch });
  assert.equal(empty.ok, true);
  assert.equal(empty.diff.trim(), "");
  writeFileSync(path.join(wt, "feature.js"), "export const x = 1;\n");
  git(wt, "add", "feature.js");
  git(wt, "commit", "-q", "-m", "feat");
  writeFileSync(path.join(wt, "README.md"), "# origin\nmore\n");
  writeFileSync(path.join(wt, "AGENTS.md"), "# rules\n<!-- GATEWAY-INSTRUCTIONS:START -->\nmanaged\n<!-- GATEWAY-INSTRUCTIONS:END -->\n");
  const result = await core.computeCodeChannelDiff({ worktree: wt, baseRef: made.baseRef, branch: made.branch });
  assert.equal(result.ok, true, result.error);
  assert.match(result.diff, /\+export const x = 1;/);
  assert.match(result.diff, /\+more/);
  assert.doesNotMatch(result.diff, /GATEWAY-INSTRUCTIONS/);
  assert.equal(result.files, 2);
  assert.equal(result.head, made.branch);
  const missing = await core.computeCodeChannelDiff({ worktree: path.join(repo, ".worktrees", "nope") });
  assert.equal(missing.ok, false);
});

// ── the Slack half ─────────────────────────────────────────────────────────────────────────

test("opening registers a child channel: Slack create linked to the origin, inherited meta, a task worktree, status and context bar", async () => {
  const slack = fakeSlack();
  const originMeta = await getChannelMeta(originSlug);
  const originDir = effectiveWorkDir(originSlug, originMeta);
  const result = await slackCc.openCodeChannel({
    originChannelId: ORIGIN, originSlug, originMeta, originDir, originThreadTs: "1700000000.000100", originMessageTs: "1700000000.000100",
    requesterId: REQUESTER, name: "code task", task: "Add the export button\nto the report page", mode: "auto",
  }, { api: slack.api });
  assert.equal(result.channelId, CODE);
  assert.equal(result.mode, "worktree");
  assert.match(result.branch, /^code\//);
  const create = slack.of("agents.conversations.create")[0];
  assert.equal(create.origin_channel_id, ORIGIN);
  assert.equal(create.origin_message_ts, "1700000000.000100");
  assert.equal(create.name, "code task");
  assert.match(create.session_id, /^cgcc:C_CC_ORIGIN:1700000000\.000100$/);
  assert.equal("is_private" in create, false, "privacy follows the origin unless forced");
  const status = slack.of("agents.sessions.setStatus")[0];
  assert.deepEqual(status, { channel_id: CODE, status: "active", title: "code task" });
  const bar = slack.of("agents.conversations.setProperties")[0].code_channel.context_bar_items;
  assert.deepEqual(bar.map((i) => i.key), ["folder", "branch"]);
  assert.equal(bar[1].label, result.branch);

  const entry = await getChannelEntry(CODE);
  assert.ok(entry);
  const meta = await getChannelMeta(entry.slug);
  assert.equal(core.isCodeChannelMeta(meta), true);
  assert.equal(meta.codeChannel.task, "Add the export button to the report page");
  assert.equal(meta.codeChannel.createdBy, REQUESTER);
  assert.equal(meta.codeChannel.originThreadTs, "1700000000.000100");
  assert.equal(meta.workDir, originDir);
  assert.equal(effectiveWorkDir(entry.slug, meta), originDir, "the code channel runs in the origin's folder");
  assert.equal(meta.env.ORIGIN_TOKEN.value, "sekrit-origin");
  assert.deepEqual(meta.allowedUsers, [REQUESTER]);
  assert.ok(existsSync(path.join(meta.codeChannel.worktree, "README.md")));
  assert.match(core.codeChannelPreamble(meta), /\[Slack code channel\].*task worktree `.*\.worktrees/s);
  assert.match(core.codeChannelKickoffPrompt(meta.codeChannel), /Add the export button/);
});

test("channel-scoped catalog skills of the origin count for the code channel, so the shared folder passes the grant guard", async () => {
  const { channelSkillGrants } = await import("../src/gateway/skills/templates.js");
  const { assertWorkspaceSkillsCompatible } = await import("../src/gateway/skills/workspace-sync.js");
  const catalog = await import("../src/gateway/skills/catalog.js");
  // A catalog skill scoped to the ORIGIN channel id (the repo section of that channel).
  catalog.putSkillRevision({ files: [{ path: "SKILL.md", content: "---\nname: Origin Section Skill\ndescription: scoped to the origin\n---\n\n# Origin Section Skill\n" }], ownerKind: "local", channelScope: ORIGIN });
  const originMeta = await getChannelMeta(originSlug);
  assert.ok(channelSkillGrants(originMeta).includes("origin-section-skill"));
  const entry = await getChannelEntry(CODE);
  const meta = await getChannelMeta(entry.slug);
  assert.deepEqual(channelSkillGrants(meta), channelSkillGrants(originMeta));
  await assertWorkspaceSkillsCompatible(entry.slug, meta);
  await assertWorkspaceSkillsCompatible(originSlug, originMeta);
});

test("a change in the origin reaches the code channel on the next sync, and an unchanged origin writes nothing", async () => {
  const entry = await getChannelEntry(CODE);
  const before = await getChannelMeta(entry.slug);
  const same = await core.syncCodeChannelMeta(entry.slug, before);
  assert.equal(same, before, "identical projection returns the same record (no write)");
  await patchChannelMeta(originSlug, { allowedUsers: [REQUESTER, ADMIN], skills: ["origin-skill", "new-skill"], env: { ...before.env, ROTATED: { value: "v2", provider: "", setBy: ADMIN, setAt: "2026-01-02T00:00:00Z" } } });
  const after = await core.syncCodeChannelMeta(entry.slug, before);
  assert.deepEqual(after.allowedUsers, [REQUESTER, ADMIN]);
  assert.deepEqual(after.skills, ["origin-skill", "new-skill"]);
  assert.equal(after.env.ROTATED.value, "v2");
  assert.equal(after.channelId, CODE, "identity stays the code channel's");
  assert.deepEqual(after.codeChannel, before.codeChannel);
  assert.deepEqual((await getChannelMeta(entry.slug)).skills, ["origin-skill", "new-skill"], "persisted");
});

test("the Code tab is published once per distinct diff and archiving posts the wrap-up, closes and records", async () => {
  const entry = await getChannelEntry(CODE);
  const meta = await getChannelMeta(entry.slug);
  slackCc.__resetCodeChannelState();
  const slack = fakeSlack();
  assert.deepEqual(await slackCc.refreshCodeChannelDiff(meta, { api: slack.api }), { ok: true, skipped: true, empty: true });
  writeFileSync(path.join(meta.codeChannel.worktree, "new.txt"), "hello\n");
  git(meta.codeChannel.worktree, "add", "new.txt");
  const first = await slackCc.refreshCodeChannelDiff(meta, { api: slack.api });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.files, 1);
  const view = slack.of("agents.conversations.setView")[0];
  assert.equal(view.type, "diff");
  assert.match(view.content, /\+hello/);
  assert.equal(view.head_branch, meta.codeChannel.branch);
  assert.equal("view_key" in view, false, "diff views are the channel's singleton");
  const second = await slackCc.refreshCodeChannelDiff(meta, { api: slack.api });
  assert.equal(second.unchanged, true);
  assert.equal(slack.of("agents.conversations.setView").length, 1);

  const archived = await slackCc.archiveCodeChannel({ slug: entry.slug, meta, summary: "Done: export button shipped on code/x." }, { api: slack.api });
  assert.equal(archived.summaryTs, "1700000100.000001");
  assert.deepEqual(slack.of("agents.sessions.setStatus").at(-1), { channel_id: CODE, status: "closed" });
  assert.deepEqual(slack.of("agents.conversations.archive")[0], { channel_id: CODE, summary_message_ts: "1700000100.000001" });
  assert.match((await getChannelMeta(entry.slug)).codeChannel.archivedAt, /^\d{4}-/);
  assert.ok(existsSync(meta.codeChannel.worktree), "archiving never deletes the task branch");
  // Put it back for the later tests.
  await patchChannelMeta(entry.slug, (current) => ({ codeChannel: { ...current.codeChannel, archivedAt: "" } }));
});

test("eligibility refusals are named, and views are validated before Slack sees them", async () => {
  const slack = fakeSlack({ refuse: { "agents.conversations.create": "feature_disabled" } });
  const originMeta = await getChannelMeta(originSlug);
  await assert.rejects(
    () => slackCc.openCodeChannel({ originChannelId: ORIGIN, originSlug, originMeta, originDir: effectiveWorkDir(originSlug, originMeta), originThreadTs: "1.1", requesterId: REQUESTER, task: "x" }, { api: slack.api }),
    (error) => error.code === "feature_disabled" && /Slack Code is not enabled/.test(error.message),
  );
  assert.equal(slackCc.isCodeChannelEligibilityError("user_not_enabled"), true);
  assert.equal(slackCc.isCodeChannelEligibilityError("invalid_blocks"), false);
  const api = fakeSlack().api;
  await assert.rejects(() => slackCc.setCodeChannelView(CODE, { type: "html", content: "<html></html>" }, { api }), /needs a stable `key`/);
  await assert.rejects(() => slackCc.setCodeChannelView(CODE, { type: "pull_request", pr_url: "http://evil/pull/1" }, { api }), /valid https pull-request URL/);
  await assert.rejects(() => slackCc.setCodeChannelView(CODE, { type: "html", key: "p.html", content: "x".repeat(core.CODE_CHANNEL_VIEW_MAX_BYTES + 1) }, { api }), /larger than Slack accepts/);
  await assert.rejects(() => slackCc.setCodeChannelView(CODE, { type: "hologram" }, { api }), /Unknown view type/);
  const ok = fakeSlack();
  await slackCc.setCodeChannelView(CODE, { type: "pull_request", pr_url: "https://github.com/o/r/pull/7" }, { api: ok.api });
  assert.deepEqual(ok.of("agents.conversations.setView")[0], { channel_id: CODE, type: "pull_request", pr_url: "https://github.com/o/r/pull/7" });
  assert.deepEqual(slackCc.normalizeContextItems([{ key: "a", label: "A", icon: "nope", url: "ftp://x" }, { key: "a", label: "dup" }, { key: "b", label: "B", icon: "branch", url: "https://x.example/b" }]),
    [{ key: "a", label: "A" }, { key: "b", label: "B", icon: "branch", url: "https://x.example/b" }]);
});

// ── sessions, status and Stop at channel level ─────────────────────────────────────────────

test("a channel-wide session is addressed by channel id alone, skips the legacy thread bridge, and Stop sweeps the channel", async () => {
  resetAgentSessionsMode();
  const calls = [];
  const client = { apiCall: async (method, payload) => { calls.push([method, payload]); return { ok: true }; } };
  assert.equal(await setAgentSessionStatus(client, { channel: CODE, phrase: "thinking", channelSession: true, username: "Opus" }), true);
  assert.equal(await setAgentSessionStatus(client, { channel: CODE, channelSession: true }), true);
  assert.deepEqual(calls.map(([m, p]) => [m, p.channel_id, "thread_ts" in p, p.status]), [
    ["agents.sessions.setStatus", CODE, false, "processing"],
    ["agents.sessions.setStatus", CODE, false, "active"],
  ]);
  assert.equal(await setAgentSessionStatus(client, { channel: CODE, phrase: "x" }), false, "no thread and not a channel session → nothing to drive");
  calls.length = 0;
  assert.equal(await renameAgentSession(client, { channel: CODE, title: "Export button", channelSession: true }), true);
  assert.deepEqual(calls, [["agents.sessions.rename", { channel_id: CODE, title: "Export button" }]]);
  calls.length = 0;
  assert.equal(await setAssistantStatus(client, CODE, "", "thinking", [], { channelSession: true }), true);
  assert.equal(calls[0][0], "agents.sessions.setStatus");
  assert.equal(await setAssistantStatus(client, "C_OTHER", "", "thinking"), false);

  // The Stop button without a thread: the channel's one session.
  assert.deepEqual(stoppedSessionTarget({ channel: CODE, user: REQUESTER }), { channel: CODE, threadTs: "", user: REQUESTER, streamingMessageTs: [] });
  const events = new Map();
  const stops = [];
  const statuses = [];
  registerAgentInterfaceHandlers({ event: (n, h) => events.set(n, h), action: () => {} }, {
    botUserId: "UBOT",
    seenEvents: { add: () => true },
    authorizedControlEntry: async () => ({ slug: "code-slug" }),
    stopRunsInChannel: async (_c, channel, slug, user, threadKey) => { stops.push({ channel, slug, user, threadKey }); return 0; },
    setAssistantStatus: async (_c, channel, threadTs, status, _lm, opts) => { statuses.push([channel, threadTs, status, opts?.channelSession]); return true; },
    isCodeChannel: async (channel) => channel === CODE,
  });
  const handler = events.get("agent_session_stopped");
  await handler({ event: { channel: CODE, user: REQUESTER, event_ts: "9.1", streaming_message_ts: [] }, client: {}, body: {} });
  assert.deepEqual(stops, [{ channel: CODE, slug: "code-slug", user: REQUESTER, threadKey: null }], "null sweeps every run in the channel");
  assert.deepEqual(statuses, [[CODE, "", "", true]]);
  await handler({ event: { channel: "C_PLAIN", user: REQUESTER, event_ts: "9.2" }, client: {}, body: {} });
  assert.equal(stops.length, 1, "a thread-less stop outside a code channel names no session and is ignored");
});

// ── the gateway tools ─────────────────────────────────────────────────────────────────────

const bodyText = (result) => result.content.map((c) => c.text || "").join("\n");

async function withTools({ channelId, slug, authorId = REQUESTER, threadKey = "1700000000.000100", handlers = {}, overrides = {} }, run) {
  const ctx = ctxFromClaims({ channelId, slug, authorId, engine: "claude", origin: "slack_foreground", principalTrusted: true, toolset: "full", threadKey }, { daemon: createDirectDaemonIpc(handlers) });
  Object.assign(ctx, overrides);
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "cc-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try { return await run(client, server); } finally { await client.close(); await server.close(); }
}

test("code_channel open is a card the requester confirms; the saved call opens the channel and kicks off the first turn", async () => {
  const approvals = [];
  const kickoffs = [];
  const opened = [];
  const handlers = {
    approval: async (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "appr-cc" }; },
    "code-channel": async (body) => { kickoffs.push(body); return { ok: true }; },
  };
  const fakeOpen = async (args) => { opened.push(args); return { channelId: CODE, slug: "code-slug", name: "#code-task", mode: "worktree", branch: "code/code-slug", worktree: "/w", meta: { codeChannel: { task: args.task } } }; };
  await withTools({ channelId: ORIGIN, slug: originSlug, handlers, overrides: { openCodeChannel: fakeOpen } }, async (client, server) => {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes("code_channel"));
    for (const name of ["open_code_channel", "update_code_channel", "archive_code_channel"]) assert.ok(!tools.includes(name), `${name} is retired`);
    const pending = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "open", task: "Add the export button", mode: "auto" } }));
    assert.match(pending, /awaiting approval/);
    assert.equal(opened.length, 0, "nothing is created before the click");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].requiredTier, "owner");
    assert.match(approvals[0].toolInput.details, /Open a Slack code channel for: Add the export button/);
    assert.match(approvals[0].toolInput.details, /a task branch in a git worktree when the folder is a repository/);
    assert.deepEqual([approvals[0].durableAction.tool, approvals[0].durableAction.args.action], ["code_channel", "open"]);
    // The click: the daemon applies the exact saved call as the requester.
    const applied = await server.invokeApproved("code_channel", approvals[0].durableAction.args);
    assert.equal(applied.ok, true);
    // The settled card shows this text as written, so it names the channel instead of carrying
    // Slack markup, and hands the card the conversation to link (approval-card.ts).
    assert.match(applied.text, /Opened code channel #code-task for: Add the export button/);
    assert.doesNotMatch(applied.text, /<#/);
    // The id is said in words, so the agent that reads the result can still point at the channel.
    assert.match(applied.text, new RegExp(`Channel id: ${CODE}\\.`));
    assert.deepEqual(applied.opened, { conversationId: CODE, label: "Open the code channel" });
    assert.match(applied.text, /branch `code\/code-slug`/);
    assert.match(applied.text, /started working there/);
    assert.equal(opened[0].requesterId, REQUESTER);
    assert.equal(opened[0].originThreadTs, "1700000000.000100");
    assert.equal(opened[0].originSlug, originSlug);
    assert.deepEqual(kickoffs, [{ action: "kickoff", channelId: CODE, requesterId: REQUESTER, task: "Add the export button" }]);
  });
  assert.ok(DAEMON_IPC_KINDS.includes("code-channel"));
  // Refusals: a synthetic session key (no origin message), a DM, and inside a code channel.
  await withTools({ channelId: ORIGIN, slug: originSlug, handlers, threadKey: "sched-1-2", overrides: { openCodeChannel: fakeOpen } }, async (client, server) => {
    assert.match((await server.invokeApproved("code_channel", { action: "open", task: "xyz" })).text, /no originating message/);
  });
  const codeEntry = await getChannelEntry(CODE);
  await withTools({ channelId: CODE, slug: codeEntry.slug, handlers, overrides: { openCodeChannel: fakeOpen } }, async (client, server) => {
    assert.match((await server.invokeApproved("code_channel", { action: "open", task: "xyz" })).text, /already a code channel/);
  });
});

// Live Slack refuses a session title carrying ":" (and most other ASCII punctuation) with
// invalid_name; the code-channel helper surfaces it as `.code`.
function titleRefusingSlack({ refuseAllTitles = false } = {}) {
  const slack = fakeSlack();
  const api = async (method, payload) => {
    if ("title" in payload && (refuseAllTitles || /[:;#<>&/?=*|]/.test(payload.title))) {
      slack.calls.push([method, payload]);
      throw Object.assign(new Error(slackCc.describeCodeChannelError("invalid_name", method)), { code: "invalid_name" });
    }
    return slack.api(method, payload);
  };
  return { ...slack, api };
}

test("code_channel update reports the title Slack actually accepted", async () => {
  const codeEntry = await getChannelEntry(CODE);
  const slack = titleRefusingSlack();
  await withTools({ channelId: CODE, slug: codeEntry.slug, threadKey: core.CODE_CHANNEL_SESSION_KEY, overrides: { codeChannelApi: slack.api } }, async (client) => {
    const out = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "Export: CSV + PDF" } }));
    assert.match(out, /✔️ Title: Export - CSV PDF \(Slack refuses `:` and most other punctuation in session titles\)/);
    const plain = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "Export CSV" } }));
    assert.match(plain, /✔️ Title: Export CSV$/m);
  });
});

test("code_channel update works only inside a code channel and publishes tabs, context items and the title; archive is a card anyone there approves", async () => {
  const codeEntry = await getChannelEntry(CODE);
  const slack = fakeSlack();
  await withTools({ channelId: ORIGIN, slug: originSlug, overrides: { codeChannelApi: slack.api } }, async (client, server) => {
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "x" } })), /only works inside a Slack code channel/);
    // The archive card is posted before the handler runs; the applied call still refuses outside a code channel.
    assert.match((await server.invokeApproved("code_channel", { action: "archive" })).text, /only works inside a Slack code channel/);
  });
  const approvals = [];
  const handlers = { approval: async (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "appr-arch" }; } };
  await withTools({ channelId: CODE, slug: codeEntry.slug, threadKey: core.CODE_CHANNEL_SESSION_KEY, handlers, overrides: { codeChannelApi: slack.api } }, async (client, server) => {
    const out = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update",
      title: "Export button",
      context_items: [{ key: "ci", label: "Tests passing", icon: "terminal" }],
      view: { type: "html", key: "preview.html", name: "Preview", content: "<!doctype html><html><body>hi</body></html>" },
    } }));
    assert.match(out, /✔️ Title: Export button/);
    assert.match(out, /✔️ Context bar: Tests passing · /);
    assert.match(out, /✔️ html tab Preview published/);
    assert.deepEqual(slack.of("agents.sessions.rename")[0], { channel_id: CODE, title: "Export button" });
    const bar = slack.of("agents.conversations.setProperties")[0].code_channel.context_bar_items;
    assert.equal(bar[0].key, "ci");
    assert.ok(bar.some((i) => i.key === "branch"), "the defaults stay");
    assert.deepEqual(slack.of("agents.conversations.setView")[0], { channel_id: CODE, type: "html", name: "Preview", view_key: "preview.html", content: "<!doctype html><html><body>hi</body></html>" });
    const pr = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", view: { type: "pull_request", pr_url: "https://github.com/o/r/pull/9" } } }));
    assert.match(pr, /pull_request tab .*published/);
    assert.ok(slack.of("agents.conversations.setProperties").at(-1).code_channel.context_bar_items.some((i) => i.key === "pr" && i.url === "https://github.com/o/r/pull/9"));
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update" } })), /Nothing to update/);

    const pending = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "archive", summary: "All done." } }));
    assert.match(pending, /awaiting approval/);
    assert.equal(approvals[0].requiredTier, "");
    assert.match(approvals[0].toolInput.details, /Archive this code channel after posting the wrap-up/);
    assert.equal(slack.of("agents.conversations.archive").length, 0);
    const applied = await server.invokeApproved("code_channel", approvals[0].durableAction.args);
    assert.equal(applied.ok, true, applied.text);
    assert.match(applied.text, /Archived #\S+\..*shared back/);
    assert.doesNotMatch(applied.text, /<#/, "the settled card shows the text as written");
    assert.equal(slack.of("agents.conversations.archive").length, 1);
    assert.match((await server.invokeApproved("code_channel", { action: "archive" })).text, /already archived/);
  });
});

// ── declarations: capability, guide, manifest, tool inventory ─────────────────────────────

test("code-channel session titles Slack refuses for their characters are retried once in the accepted form", async () => {
  const slack = titleRefusingSlack();
  await slackCc.setCodeChannelStatus(CODE, "active", { title: "Fix: export button / report?" }, { api: slack.api });
  assert.deepEqual(slack.of("agents.sessions.setStatus").map((p) => p.title), ["Fix: export button / report?", "Fix - export button report"]);
  const renamed = await slackCc.renameCodeChannel(CODE, "  Ship #12: CSV export  ", { api: slack.api });
  assert.equal(renamed.appliedTitle, "Ship 12 - CSV export");
  assert.deepEqual(slack.of("agents.sessions.rename").map((p) => p.title), ["Ship #12: CSV export", "Ship 12 - CSV export"]);
  // An accepted title is sent once, unchanged.
  const plain = titleRefusingSlack();
  assert.equal((await slackCc.renameCodeChannel(CODE, "Export button (v2), step-3.", { api: plain.api })).appliedTitle, "Export button (v2), step-3.");
  assert.equal(plain.of("agents.sessions.rename").length, 1);
});

test("a code-channel title Slack still refuses never costs the session its status; other errors still surface", async () => {
  const slack = titleRefusingSlack({ refuseAllTitles: true });
  await slackCc.setCodeChannelStatus(CODE, "active", { title: "Fix: export", username: "Opus" }, { api: slack.api });
  assert.deepEqual(slack.of("agents.sessions.setStatus"), [
    { channel_id: CODE, status: "active", username: "Opus", title: "Fix: export" },
    { channel_id: CODE, status: "active", username: "Opus", title: "Fix - export" },
    { channel_id: CODE, status: "active", username: "Opus" },
  ]);
  await assert.rejects(slackCc.renameCodeChannel(CODE, "Plain title", { api: slack.api }), (error) => error.code === "invalid_name");
  const bare = titleRefusingSlack();
  await slackCc.setCodeChannelStatus(CODE, "active", { title: ":: // ??" }, { api: bare.api });
  assert.deepEqual(bare.of("agents.sessions.setStatus"), [{ channel_id: CODE, status: "active", title: ":: // ??" }, { channel_id: CODE, status: "active" }],
    "nothing meaningful survives, so the status is written without a title");
  const denied = fakeSlack({ refuse: { "agents.sessions.setStatus": "not_authorized" } });
  await assert.rejects(slackCc.setCodeChannelStatus(CODE, "active", { title: "Fix: x" }, { api: denied.api }), (error) => error.code === "not_authorized");
  assert.equal(denied.of("agents.sessions.setStatus").length, 1, "only invalid_name earns a retry");
});

test("a channel-wide renameAgentSession gets the same single accepted-form retry", async () => {
  resetAgentSessionsMode();
  const titles = [];
  const client = { apiCall: async (method, payload) => {
    titles.push(payload.title);
    if (payload.title.includes(":")) throw Object.assign(new Error("invalid_name"), { code: "slack_webapi_platform_error", data: { error: "invalid_name" } });
    return { ok: true };
  } };
  assert.equal(await renameAgentSession(client, { channel: CODE, title: "Export: button", channelSession: true }), true);
  assert.deepEqual(titles, ["Export: button", "Export - button"]);
});

test("code channels are a declared capability: Slack native, Google Chat spaces, Teams none; each guide is its own", async () => {
  assert.equal(platformSupports("slack", "codeChannels"), "native");
  assert.equal(capabilitiesFor("googlechat").codeChannels, "space");
  assert.equal(capabilitiesFor("msteams").codeChannels, "none");
  const slackGuide = await resolvedGuideFiles("slack");
  assert.ok(slackGuide.has("references/code-channels.md"));
  assert.match(slackGuide.get("references/code-channels.md").src, /platforms\/slack\//);
  const chatGuide = await resolvedGuideFiles("googlechat");
  assert.match(chatGuide.get("references/code-channels.md").src, /platforms\/googlechat\//);
  assert.equal((await resolvedGuideFiles("msteams")).has("references/code-channels.md"), false);
  const skill = readFileSync(new URL("../src/gateway/gateway-usage/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /code channel.*references\/code-channels\.md.*`code_channel`: `open`/s);
  const reference = readFileSync(new URL("../src/gateway/gateway-usage/platforms/slack/code-channels.md", import.meta.url), "utf8");
  assert.match(reference, /ONLY when the requester explicitly asks/);
  assert.match(reference, /`code_channel`, action `update`/);
  assert.match(reference, /`code_channel` with `action:"archive"`/);
  const manifest = JSON.parse(readFileSync(new URL("../slack-app-manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.features.code_channels.enabled, true);
  assert.ok(manifest.oauth_config.scopes.bot.includes("code_channels:manage"));
  assert.ok(GATEWAY_TOOL_NAMES.includes("code_channel"));
  for (const name of ["open_code_channel", "update_code_channel", "archive_code_channel"]) assert.ok(!GATEWAY_TOOL_NAMES.includes(name), name);
});

test("code_channel registers where the code-channel capability is declared: Slack and Google Chat, never Teams", async () => {
  const { LISTING_MEMBER, seedToolListing, toolListing } = await import("./fixtures/gateway-tool-listing.ts");
  const seen = [];
  for (const place of await seedToolListing()) {
    const { registered } = await toolListing({ ...place.channel, authorId: LISTING_MEMBER });
    const declared = capabilitiesFor(place.platform).codeChannels;
    assert.equal(registered.includes("code_channel"), declared !== "none", `${place.platform}: codeChannels ${declared}`);
    for (const name of ["open_code_channel", "update_code_channel", "archive_code_channel"]) assert.ok(!registered.includes(name), `${place.platform}: ${name} is retired`);
    seen.push(place.platform);
  }
  assert.deepEqual(seen.sort(), ["googlechat", "msteams", "slack"]);
});

// The tool reaches Slack's calls through the adapter's `codeChannels` service, loaded on first
// use: listing the gateway tools on Teams or Google Chat (or on Slack) never loads
// src/slack/code-channels.js; a call does. A child process, because this file imports the module.
test("the Slack code-channel calls load only when a Slack code-channel call is made", async () => {
  const { platformService, platformFor } = await import("../src/platforms/registry.js");
  const native = platformService("slack", "codeChannels")();
  assert.equal(native, platformFor("slack").codeChannels(), "one service object");
  assert.deepEqual(native.contextBarIcons, slackCc.CONTEXT_BAR_ICONS);
  assert.deepEqual(await native.normalizeContextItems([{ key: "ci", label: "CI", icon: "terminal" }, { key: "ci", label: "dup" }]), [{ key: "ci", label: "CI", icon: "terminal" }]);
  assert.equal(await native.isEligibilityError("missing_scope"), true);
  const url = (rel) => JSON.stringify(new URL(rel, import.meta.url).href);
  const script = `
    import nodeModule from "node:module";
    const loads = [];
    nodeModule.registerHooks({ load(u, c, next) { if (u.endsWith("/src/slack/code-channels.js")) loads.push(u); return next(u, c); } });
    const { ensureTestEnv } = await import(${url("./helpers.js")});
    ensureTestEnv();
    const { LISTING_ADMIN, LISTING_MEMBER, seedToolListing, toolListing } = await import(${url("./fixtures/gateway-tool-listing.ts")});
    const { platformService } = await import(${url("../src/platforms/registry.js")});
    const out = { listed: {}, loadedAfter: {} };
    const places = await seedToolListing();
    const order = [...places.filter((p) => p.platform !== "slack"), ...places.filter((p) => p.platform === "slack")];
    for (const place of order) {
      for (const [role, author] of [["admin", LISTING_ADMIN], ["member", LISTING_MEMBER]]) {
        const { listed } = await toolListing({ ...place.channel, authorId: author });
        out.listed[place.platform + "/" + role] = listed.includes("code_channel");
      }
      out.loadedAfter[place.platform] = loads.length;
    }
    await platformService("slack", "codeChannels")().isEligibilityError("x");
    out.loadedAfter.call = loads.length;
    process.stdout.write(JSON.stringify(out));
  `;
  const { execFileSync } = await import("node:child_process");
  const result = JSON.parse(execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8", env: process.env }));
  assert.deepEqual(result.listed, {
    "msteams/admin": false, "msteams/member": false,
    "googlechat/admin": true, "googlechat/member": true,
    "slack/admin": true, "slack/member": true,
  });
  assert.deepEqual(result.loadedAfter, { msteams: 0, googlechat: 0, slack: 0, call: 1 });
});

// ── Slack regression pins (before the platform-neutral seams) ───────────────────────────────

test("Slack: the code-channel preamble, tool descriptions and the kickoff IPC stay exactly as shipped", async () => {
  const meta = {
    channelId: CODE, name: "#code-task",
    codeChannel: { originSlug, originChannelId: ORIGIN, createdBy: REQUESTER, task: "Ship it", mode: "worktree", worktree: "/w/.worktrees/t", branch: "code/t", baseRef: "origin/main" },
  };
  assert.equal(core.codeChannelPreamble(meta),
    "[Slack code channel] You are working in the Slack code channel <#C_CC_CODE> (#code-task), opened by <@U_CC_REQ> from <#C_CC_ORIGIN> for ONE task:\n" +
    "Task: Ship it\n" +
    "Work ONLY inside the task worktree `/w/.worktrees/t` (branch `code/t`, branched from `origin/main`); use paths under it, commit there, and never edit the checkout root. Its diff against the base is published to the channel's Code tab automatically after each of your turns (commit or leave changes in the tree — both show; new files show once `git add`ed).\n" +
    "Replies here are posted top-level in the channel (not in a thread) and everyone in it can read and answer you without @-mentioning; keep channel messages for questions, decisions and short progress notes, and put the work itself in the channel's artifact tabs with the gateway tool `code_channel` action `update` (an HTML preview, a Block Kit view, a pull-request link, extra context-bar items, a session title). " +
    "When the task is complete, post a wrap-up and ask whether to archive the channel; call `code_channel` action `archive` only when the requester agrees. Do not open another code channel from here.\n");
  await withTools({ channelId: ORIGIN, slug: originSlug }, async (client) => {
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    // One tool since 0.7.3: the three older descriptions are its action lines, word for word.
    const { description, inputSchema } = tools.code_channel;
    assert.match(description, /^Slack CODE CHANNELS: a dedicated channel where this agent works on one task/);
    assert.match(description, /^- `open`: open a Slack CODE CHANNEL for the task in this thread\. Call it ONLY when the requester explicitly asks/m);
    assert.match(description, /Not available from a DM or from inside another code channel/);
    assert.match(description, /^- `update`: inside a Slack code channel: publish or refresh an artifact tab/m);
    assert.match(description, /^- `archive`: archive this Slack code channel when its task is done/m);
    assert.doesNotMatch(description, /Replaces:/, "the description names no older tool");
    assert.deepEqual(inputSchema.properties.action.enum, ["open", "update", "archive"]);
    assert.deepEqual(Object.keys(inputSchema.properties).sort(), ["action", "context_items", "mode", "name", "private", "refresh_diff", "summary", "task", "title", "view"]);
  });
  const { handleCodeChannelIpc } = await import("../src/slack/code-channel-kickoff.js");
  await assert.rejects(handleCodeChannelIpc({ action: "nope" }, {}), /unknown code-channel action "nope"/);
  await assert.rejects(handleCodeChannelIpc({ action: "kickoff", channelId: CODE, requesterId: REQUESTER }, { slack: { snapshot: () => ({ connected: false }) } }), /Slack is not connected/);
});
