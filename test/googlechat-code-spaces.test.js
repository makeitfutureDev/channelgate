// Code channels on Google Chat ("code spaces", `codeChannels: "space"`): a new named space the app
// creates with app authentication, the requester added, registered as a CHILD of the origin space
// (the shared gateway/code-channels.js core), one session for the whole space, the first turn
// started as the requester; behind the operator's prerequisite switch, which fails closed.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();

const spaces = await import("../src/platforms/googlechat/code-spaces.ts");
const core = await import("../src/gateway/code-channels.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta, getChannelEntry } = await import("../src/config/store.js");
const { workspaceFolder } = await import("../src/config/paths.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
const { makeInbound } = await import("../src/platforms/inbound.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { saveSettings } = await import("../src/config/settings.js");

const REQUESTER = "ana@example.com";
const ORIGIN = "gchat:spaces/CCORIGIN";
const ORIGIN_THREAD = "spaces/CCORIGIN/threads/T1";
const NEW_SPACE = "spaces/CCNEW";
let originSlug;

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } });
}

test.before(async () => {
  await setUser(REQUESTER, { name: "Ana Pop", approved: true, isAdmin: false, platform: "googlechat", googleChatUserName: "users/111" });
  const entry = await upsertChannelEntry(ORIGIN, { name: "Origin", type: "channel", isDM: false, platform: "googlechat" });
  originSlug = entry.slug;
  await saveChannelMeta(originSlug, {
    channelId: ORIGIN, name: "Origin", type: "channel", isDM: false, platform: "googlechat",
    access: "approved", skills: ["origin-skill"], allowBash: true,
    env: { ORIGIN_TOKEN: { value: "sekrit-origin", provider: "github", setBy: REQUESTER, setAt: "2026-01-01T00:00:00Z" } },
  });
  const dir = workspaceFolder(originSlug, "googlechat");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "# origin\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
});

// A fake app-scope client and a fake live connector, recording every call.
function fakeApp({ takenNames = 0, managerRefused = false, memberRefused = false, space: created = NEW_SPACE } = {}) {
  const calls = [];
  let creates = 0;
  return {
    calls,
    of: (m) => calls.filter(([name]) => name === m).map(([, ...args]) => args),
    api: {
      async createSpace(space, requestId) {
        calls.push(["createSpace", space, requestId]);
        if (creates++ < takenNames) throw Object.assign(new Error("ALREADY_EXISTS"), { status: 409, reason: "ALREADY_EXISTS" });
        return { name: created, displayName: space.displayName, ...(created === NEW_SPACE ? { spaceUri: "https://chat.google.com/room/CCNEW?cls=11" } : {}) };
      },
      async addMember(space, member, opts = {}) {
        calls.push(["addMember", space, member, opts]);
        if (memberRefused || (opts.manager && managerRefused)) throw Object.assign(new Error("PERMISSION_DENIED"), { status: 403 });
        return { name: `${space}/members/1` };
      },
      async patchSpace(space, fields, mask) { calls.push(["patchSpace", space, fields, mask]); return { name: space, ...fields }; },
    },
  };
}
function fakeConnector() {
  const posts = [];
  const turns = [];
  let n = 0;
  return {
    posts, turns,
    async post({ conversationId, threadKey, text }) {
      posts.push({ conversationId, threadKey, text });
      n += 1;
      const space = String(conversationId).replace(/^gchat:/, "");
      return { messageId: `${space}/messages/M${n}`, threadKey: threadKey || `${space}/threads/W${n}` };
    },
    async readHistory() { return [{ id: `${ORIGIN_THREAD}/x`, sender: "Ana Pop", text: "Can we add CSV export?", createTime: "2026-01-01T00:00:00Z" }]; },
    startForkTurn(args) { turns.push(args); return { accepted: true }; },
  };
}

const openRequest = async (over = {}) => {
  const originMeta = await getChannelMeta(originSlug);
  return { originChannelId: ORIGIN, originSlug, originMeta, originDir: effectiveWorkDir(originSlug, originMeta), originThread: ORIGIN_THREAD,
    requesterId: REQUESTER, name: "", task: "Add the CSV export\nto the report", mode: "auto", ...over };
};

// ── the surface implementation ──────────────────────────────────────────────────────────────

test("off by default: the surface refuses with the remedy and creates nothing", async () => {
  const app = fakeApp();
  const surface = spaces.createGoogleChatCodeSpaces({ connector: fakeConnector(), appApi: () => app.api, enabled: () => false, log: { warn() {}, info() {} } });
  assert.equal(surface.problem(), spaces.CODE_SPACES_DISABLED);
  assert.match(spaces.CODE_SPACES_DISABLED, /chat\.app\.spaces.*chat\.app\.memberships.*Code spaces/s);
  await assert.rejects(surface.open(await openRequest()), (e) => e.code === "code_spaces_unavailable");
  assert.equal(app.calls.length, 0);
  const notConnected = spaces.createGoogleChatCodeSpaces({ connector: { post: async () => ({}) }, appApi: () => app.api, enabled: () => true });
  assert.equal(notConnected.problem(), spaces.CODE_SPACES_NOT_CONNECTED);
});

test("opening creates a named space, adds the requester as manager, registers a child and starts the first turn as the requester", async () => {
  const app = fakeApp({ takenNames: 1, managerRefused: false });
  const connector = fakeConnector();
  const surface = spaces.createGoogleChatCodeSpaces({ connector, appApi: () => app.api, enabled: () => true, log: { warn() {}, info() {} } });
  const result = await surface.open(await openRequest());

  // spaces.create with app auth: SPACE, the organization's customer, a description; a taken name retries with a suffix.
  const creates = app.of("createSpace");
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0][0], { spaceType: "SPACE", displayName: "Code: Add the CSV export to the report", customer: "customers/my_customer", spaceDetails: { description: "Add the CSV export to the report" } });
  assert.equal(creates[1][0].displayName, "Code: Add the CSV export to the report (2)");
  assert.match(creates[0][1], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(creates[0][1], creates[1][1], "each attempt has its own idempotency key");
  assert.equal(creates[0][1], spaces.codeSpaceRequestId(ORIGIN, ORIGIN_THREAD, REQUESTER, "Add the CSV export to the report", "0"), "a retried approval returns the same space");
  assert.deepEqual(app.of("addMember"), [[NEW_SPACE, "users/ana@example.com", { manager: true }]]);
  assert.equal(result.manager, true);

  // Registered as a child of the origin, under the qualified id, with the origin's policy and folder.
  assert.equal(result.channelId, "gchat:spaces/CCNEW");
  assert.equal(result.url, "https://chat.google.com/room/CCNEW?cls=11");
  const entry = await getChannelEntry("gchat:spaces/CCNEW");
  assert.equal(entry.platform, "googlechat");
  const meta = await getChannelMeta(entry.slug);
  assert.equal(core.isCodeChannelMeta(meta), true);
  assert.equal(meta.platform, "googlechat");
  assert.equal(meta.codeChannel.originChannelId, ORIGIN);
  assert.equal(meta.codeChannel.originThread, ORIGIN_THREAD);
  assert.equal(meta.codeChannel.createdBy, REQUESTER);
  assert.equal(meta.codeChannel.mode, "worktree");
  assert.match(meta.codeChannel.branch, /^code\//);
  assert.ok(existsSync(path.join(meta.codeChannel.worktree, "README.md")));
  assert.equal(meta.env.ORIGIN_TOKEN.value, "sekrit-origin");
  assert.equal(effectiveWorkDir(entry.slug, meta), effectiveWorkDir(originSlug, await getChannelMeta(originSlug)));
  assert.equal(meta.codeChannel.welcomeThread, "spaces/CCNEW/threads/W1");

  // The opening message is top-level in the new space; the first turn runs there as the requester.
  assert.equal(connector.posts[0].conversationId, NEW_SPACE);
  assert.equal(connector.posts[0].threadKey, "");
  assert.match(connector.posts[0].text, /Code space for: Add the CSV export/);
  assert.equal(result.started, true);
  const turn = connector.turns[0];
  assert.equal(turn.space, NEW_SPACE);
  assert.equal(turn.threadKey, "spaces/CCNEW/threads/W1");
  assert.equal(turn.messageId, "spaces/CCNEW/messages/M1");
  assert.deepEqual(turn.sender, { email: REQUESTER, name: "users/111", displayName: "Ana Pop" });
  assert.equal(turn.fork.sourceSessionId, "", "no session is copied");
  assert.match(turn.text, /Can we add CSV export\?/, "the origin thread is context");
  assert.match(turn.text, /This code channel was just opened.*Task: Add the CSV export to the report/s);

  // The run preamble for a space surface: mention-gated, no tabs, the right tools.
  const preamble = core.codeChannelPreamble(meta);
  assert.match(preamble, /^\[Google Chat code space\]/);
  assert.match(preamble, /mention the app/);
  assert.match(preamble, /refresh_diff/);
  assert.doesNotMatch(preamble, /Code tab|without @-mentioning/);
});

test("a refused manager role falls back to a member; a refused membership names the created space and registers nothing", async () => {
  const fallback = fakeApp({ managerRefused: true, space: "spaces/CCFALLBACK" });
  const surface = spaces.createGoogleChatCodeSpaces({ connector: fakeConnector(), appApi: () => fallback.api, enabled: () => true, log: { warn() {}, info() {} } });
  const result = await surface.open(await openRequest({ name: "csv export", mode: "in_place", originThread: "spaces/CCORIGIN/threads/T2" }));
  assert.equal(result.manager, false);
  assert.deepEqual(fallback.of("addMember").map(([, , o]) => o), [{ manager: true }, {}]);
  assert.equal(result.mode, "in_place");

  const refused = fakeApp({ memberRefused: true, space: "spaces/CCREFUSED" });
  const other = spaces.createGoogleChatCodeSpaces({ connector: fakeConnector(), appApi: () => refused.api, enabled: () => true, log: { warn() {}, info() {} } });
  await assert.rejects(other.open(await openRequest({ originThread: "spaces/CCORIGIN/threads/T3" })), (e) => e.code === "member_failed" && /was created, but you could not be added/.test(e.message));
  assert.equal(await getChannelEntry("gchat:spaces/CCREFUSED"), null, "nothing registered");
  await assert.rejects(other.open(await openRequest({ originThread: "spaces/OTHER/threads/T" })), (e) => e.code === "invalid_origin");
});

test("the app-scope client: exact requests, and an unapproved scope answers with the remedy", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/members")) return new Response(JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "Request had insufficient authentication scopes." } }), { status: 403 });
    return new Response(JSON.stringify({ name: "spaces/X" }), { status: 200 });
  };
  const api = spaces.createCodeSpaceApi({ auth: { token: async () => "tok" }, fetchImpl });
  await api.createSpace({ spaceType: "SPACE", displayName: "D", customer: "customers/my_customer" }, "rid-1");
  assert.equal(requests[0].url, "https://chat.googleapis.com/v1/spaces?requestId=rid-1");
  assert.equal(requests[0].method, "POST");
  await api.patchSpace("spaces/X", { displayName: "N" }, "displayName");
  assert.equal(requests[1].url, "https://chat.googleapis.com/v1/spaces/X?updateMask=displayName");
  assert.equal(requests[1].method, "PATCH");
  await assert.rejects(api.addMember("spaces/X", "users/a@b.c", { manager: true }), (e) => e.code === "scope_not_approved" && /chat\.app\.memberships/.test(e.message));
  assert.deepEqual(requests[2].body, { member: { name: "users/a@b.c", type: "HUMAN" }, role: "ROLE_MANAGER" });
  assert.throws(() => api.patchSpace("spaces/../x", {}, "displayName"), /not a valid resource name/);
  const unapproved = spaces.createCodeSpaceApi({ auth: { token: async () => { throw new Error("Google token request failed (401): unauthorized_client"); } }, fetchImpl });
  await assert.rejects(unapproved.createSpace({}, "r"), (e) => e.code === "scope_not_approved" && /unauthorized_client/.test(e.message) && /administrator/.test(e.message));
});

// ── the gateway tools ─────────────────────────────────────────────────────────────────────

const bodyText = (result) => result.content.map((c) => c.text || "").join("\n");
async function withTools({ channelId, slug, threadKey = ORIGIN_THREAD, handlers = {}, overrides = {} }, run) {
  const ctx = ctxFromClaims({ channelId, slug, authorId: REQUESTER, engine: "claude", origin: "googlechat_foreground", principalTrusted: true, toolset: "full", threadKey }, { daemon: createDirectDaemonIpc(handlers) });
  Object.assign(ctx, overrides);
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "cs-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try { return await run(client, server); } finally { await client.close(); await server.close(); }
}

test("code_channel open on Google Chat: refused before any card while off; a card the requester confirms once on", async () => {
  const approvals = [];
  const handlers = { approval: async (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "appr-cs" }; } };
  const opened = [];
  const fake = (problem = "") => ({
    problem: () => problem,
    open: async (req) => { opened.push(req); return { channelId: "gchat:spaces/CCNEW", slug: "s", name: "Code: x", url: "https://chat.google.com/room/CCNEW", meta: { codeChannel: { task: req.task } }, mode: "worktree", branch: "code/s", worktree: "/w", worktreeError: "", note: "", started: true, startError: "", manager: true }; },
    update: async () => [], archive: async () => ({}),
  });
  await withTools({ channelId: ORIGIN, slug: originSlug, handlers, overrides: { codeSpaces: fake(spaces.CODE_SPACES_DISABLED) } }, async (client) => {
    const tools = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t]));
    // The same tool and actions as Slack's native code channels, with this surface's own fields.
    for (const name of ["open_code_channel", "update_code_channel", "archive_code_channel"]) assert.equal(tools[name], undefined, `${name} is retired`);
    assert.match(tools.code_channel.description, /^Google Chat CODE SPACES: a new Google Chat space the app creates for ONE task/);
    assert.match(tools.code_channel.description, /^- `open`: open a Google Chat CODE SPACE for the task in this thread/m);
    assert.deepEqual(tools.code_channel.inputSchema.properties.action.enum, ["open", "update", "archive"]);
    assert.deepEqual(Object.keys(tools.code_channel.inputSchema.properties).sort(), ["action", "mode", "name", "pr_url", "refresh_diff", "summary", "task", "title"]);
    const out = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "open", task: "Add the CSV export" } }));
    assert.match(out, /Couldn't request `code_channel` with action `open`: Google Chat code spaces are off.*No approval card was posted/s);
    assert.equal(approvals.length, 0);
  });
  await withTools({ channelId: ORIGIN, slug: originSlug, handlers, overrides: { codeSpaces: fake() } }, async (client, server) => {
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "open", task: "Add the CSV export" } })), /awaiting approval/);
    assert.equal(opened.length, 0, "nothing is created before the click");
    assert.equal(approvals[0].requiredTier, "owner");
    assert.match(approvals[0].toolInput.details, /^Open a Google Chat code space for: Add the CSV export\nFiles: .*you are added to it/s);
    const applied = await server.invokeApproved("code_channel", approvals[0].durableAction.args);
    assert.equal(applied.ok, true, applied.text);
    assert.match(applied.text, /Opened code space \[Code: x\]\(https:\/\/chat\.google\.com\/room\/CCNEW\).*branch `code\/s`.*as a space manager.*started working there/s);
    assert.equal(opened[0].originThread, ORIGIN_THREAD);
    assert.equal(opened[0].requesterId, REQUESTER);
  });
  // No originating thread (a scheduled run), and from inside a code space.
  await withTools({ channelId: ORIGIN, slug: originSlug, threadKey: "sched-1", overrides: { codeSpaces: fake() } }, async (client, server) => {
    assert.match((await server.invokeApproved("code_channel", { action: "open", task: "xyz" })).text, /no originating thread/);
  });
  const codeEntry = await getChannelEntry("gchat:spaces/CCNEW");
  await withTools({ channelId: "gchat:spaces/CCNEW", slug: codeEntry.slug, threadKey: "spaces/CCNEW/threads/W1", overrides: { codeSpaces: fake() } }, async (client, server) => {
    assert.match((await server.invokeApproved("code_channel", { action: "open", task: "xyz" })).text, /already a code space/);
  });
});

test("update and archive inside a code space: rename, PR link, change summary; archive posts here and in the origin, then work stops", async () => {
  const app = fakeApp();
  const connector = fakeConnector();
  const surface = spaces.createGoogleChatCodeSpaces({ connector, appApi: () => app.api, enabled: () => true, log: { warn() {}, info() {} } });
  const codeEntry = await getChannelEntry("gchat:spaces/CCNEW");
  const meta = await getChannelMeta(codeEntry.slug);
  assert.ok(path.isAbsolute(meta.codeChannel.worktree || ""), "the task worktree of the opened space");
  writeFileSync(path.join(meta.codeChannel.worktree, "export.js"), "export const csv = 1;\n");
  git(meta.codeChannel.worktree, "add", "export.js");
  const approvals = [];
  const handlers = { approval: async (body) => { approvals.push(body); return { allow: false, pending: true, approvalId: "appr-arch" }; } };
  await withTools({ channelId: ORIGIN, slug: originSlug, overrides: { codeSpaces: surface } }, async (client) => {
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "x" } })), /only works inside a Google Chat code space/);
  });
  await withTools({ channelId: "gchat:spaces/CCNEW", slug: codeEntry.slug, threadKey: core.CODE_CHANNEL_SESSION_KEY, handlers, overrides: { codeSpaces: surface } }, async (client, server) => {
    const out = bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "CSV export", pr_url: "https://github.com/o/r/pull/7", refresh_diff: true } }));
    assert.match(out, /✔️ Space name: CSV export/);
    assert.match(out, /✔️ Pull request posted: https:\/\/github\.com\/o\/r\/pull\/7/);
    assert.match(out, /✔️ Changes posted \(1 file\)/);
    assert.deepEqual(app.of("patchSpace")[0], [NEW_SPACE, { displayName: "CSV export" }, "displayName"]);
    assert.ok(connector.posts.some((p) => p.conversationId === NEW_SPACE && /Pull request: https:\/\/github\.com\/o\/r\/pull\/7/.test(p.text)));
    assert.ok(connector.posts.some((p) => /Changes on .*code\/.*1 file, \+1 −0/s.test(p.text) && /export\.js/.test(p.text)));
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", pr_url: "http://nope" } })), /❌ Pull request: that is not a valid/);
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update" } })), /Nothing to update/);

    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "archive", summary: "Done: CSV export on the branch." } })), /awaiting approval/);
    assert.equal(approvals[0].requiredTier, "");
    const applied = await server.invokeApproved("code_channel", approvals[0].durableAction.args);
    assert.equal(applied.ok, true, applied.text);
    assert.match(applied.text, /Archived the code space\. The wrap-up was posted in the origin thread/);
    const origin = connector.posts.find((p) => p.conversationId === "spaces/CCORIGIN");
    assert.equal(origin.threadKey, ORIGIN_THREAD);
    assert.match(origin.text, /Code space .*finished:.*Done: CSV export/s);
    assert.match(app.of("patchSpace").at(-1)[1].displayName, /^Archived: /);
    assert.ok((await getChannelMeta(codeEntry.slug)).codeChannel.archivedAt);
    assert.match((await server.invokeApproved("code_channel", { action: "archive" })).text, /already archived/);
    assert.match(bodyText(await client.callTool({ name: "code_channel", arguments: { action: "update", title: "y" } })), /archived/);
  });
});

// ── the intake ──────────────────────────────────────────────────────────────────────────────

function ingestConnector() {
  const posted = [];
  return {
    platform: "googlechat", posted, capabilities: googleChatAdapter.capabilities,
    async post(payload) { posted.push(payload); return { messageId: `m${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async edit() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
}
const spaceMessage = (space, thread, over = {}) => makeInbound({ platform: "googlechat", conversationId: space, conversationName: "Code", kind: "channel",
  userId: REQUESTER, userName: "Ana Pop", text: "please continue", mentionsBot: true, threadKey: thread, messageId: `${thread}/m`, ...over });

test("ingest: a code space is one session answered in the person's thread; an archived one refuses; ordinary spaces are unchanged", async () => {
  // A fresh, active code space opened from the origin.
  const app = fakeApp({ space: "spaces/CCLIVE" });
  const surface = spaces.createGoogleChatCodeSpaces({ connector: fakeConnector(), appApi: () => app.api, enabled: () => true, log: { warn() {}, info() {} } });
  await surface.open(await openRequest({ originThread: "spaces/CCORIGIN/threads/T9", mode: "in_place" }));
  const connector = ingestConnector();
  const seen = [];
  const ingest = createIngest({ connector, run: async (args) => { seen.push(args); return { content: "ok", engine: "claude" }; }, log: { info() {}, warn() {}, error() {} } });
  await ingest(spaceMessage("spaces/CCLIVE", "spaces/CCLIVE/threads/A"));
  await ingest(spaceMessage("spaces/CCLIVE", "spaces/CCLIVE/threads/B"));
  assert.deepEqual(seen.map((s) => [s.channelId, s.threadKey]), [["gchat:spaces/CCLIVE", "code-channel"], ["gchat:spaces/CCLIVE", "code-channel"]]);
  assert.deepEqual(connector.posted.map((p) => p.threadKey), ["spaces/CCLIVE/threads/A", "spaces/CCLIVE/threads/B"], "each reply lands in the person's thread");

  // The archived space from the previous test.
  const before = seen.length;
  const result = await ingest(spaceMessage("spaces/CCNEW", "spaces/CCNEW/threads/C"));
  assert.deepEqual(result, { skipped: "code-channel-archived" });
  assert.equal(seen.length, before);
  assert.match(connector.posted.at(-1).text, /This code space is archived/);

  // An ordinary space keeps its per-thread sessions.
  await ingest(spaceMessage("spaces/CCORIGIN", "spaces/CCORIGIN/threads/Z"));
  assert.equal(seen.at(-1).threadKey, "spaces/CCORIGIN/threads/Z");
});

test("the operator switch: settings and the environment, read live", async () => {
  const { resolveGoogleChatConfig } = await import("../src/config/settings.js");
  assert.equal(resolveGoogleChatConfig().codeSpaces, false, "off by default");
  await saveSettings({ googleChatCodeSpaces: true });
  assert.equal(resolveGoogleChatConfig().codeSpaces, true);
  await saveSettings({ googleChatCodeSpaces: false });
  process.env.GOOGLE_CHAT_CODE_SPACES = "1";
  assert.equal(resolveGoogleChatConfig().codeSpaces, false, "a saved setting wins over the environment");
  delete process.env.GOOGLE_CHAT_CODE_SPACES;
});
