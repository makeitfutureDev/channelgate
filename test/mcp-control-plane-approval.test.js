// Control-plane approval gate (the 2026-08 update plan (internal repo) A3): gateway MCP tools that change future
// privileges or persistent state require a human Approve click in Slack on top of the handler's
// own authz. Exercised end-to-end over the real stdio server with a local HTTP stub standing in
// for the daemon's /internal/approval endpoint.
import path from "node:path";
import http from "node:http";
import { mkdirSync, writeFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ensureTestEnv, tempDir, testLicenseEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = ensureTestEnv();
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { mintGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { releaseUpdate, reserveUpdate } = await import("../src/gateway/update-state.js");
const { saveSettings } = await import("../src/config/settings.js");

// Stub daemon approval endpoint: records every request, answers with the scripted decision.
const approvalRequests = [];
let approvalResponse = { allow: false, reason: "denied in test" };
let restartResponse = { ok: true, id: "restart-test", waitMs: 300_000, pollMs: 30_000 };
const stub = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    // The stdio server's per-call liveness question (security audit batch 5): this channel is live.
    if (req.url === "/internal/capability") { res.setHeader("Content-Type", "application/json"); return res.end('{"ok":true}'); }
    approvalRequests.push({ url: req.url, secret: req.headers["x-cg-secret"], body: JSON.parse(body || "{}") });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url === "/internal/restart" ? restartResponse : approvalResponse));
  });
});
await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
const stubPort = stub.address().port;
after(() => stub.close());

const SLUG = "mcp-ctrl-test";
const CHANNEL = "C_MCP_CTRL";
const ISOLATED_HOME = path.join(scratch, "isolated-engine-home");
const DEFAULT_WORKSPACE_ROOT = path.join(scratch, "daemon-workspaces");
// Default channel folders are namespaced by platform: <workspace root>/<platform>/<slug>.
const DEFAULT_WORKDIR = path.join(DEFAULT_WORKSPACE_ROOT, "slack", SLUG);
// Beside the scratch gateway root, not under it: a work folder inside the gateway runtime root is
// refused by the work-folder boundary (src/gateway/workdir-boundary.js), as in production.
const CUSTOM_WORKDIR = tempDir("cg-ctrl-custom-workdir-");
mkdirSync(ISOLATED_HOME, { recursive: true });
mkdirSync(CUSTOM_WORKDIR, { recursive: true });

function gatewayClient({ author = "U_CTRL_ADMIN", port = stubPort, engine = "claude" } = {}) {
  const secret = "ctrl-test-secret";
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/mcp/gateway-server.js"],
    cwd: projectRoot,
    stderr: "pipe",
    env: {
      PATH: process.env.PATH || "",
      NODE_ENV: "test",
      CHANNELGATE_LICENSE_PUBLIC_KEY: process.env.CHANNELGATE_LICENSE_PUBLIC_KEY,
      CHANNELGATE_LICENSE_PAYLOAD: process.env.CHANNELGATE_LICENSE_PAYLOAD,
      CHANNELGATE_LICENSE_KEY: process.env.CHANNELGATE_LICENSE_KEY,
      CHANNELGATE_PLATFORM_URL: "http://127.0.0.1:9/channelgate/api",
      CG_TEST_SCRATCH: scratch,
      CHANNELGATE_DIR: scratch,
      CHANNELGATE_DB: path.join(scratch, "gateway.db"),
      CG_GATEWAY_CAPABILITY: mintGatewayCapability({ secret, channelId: CHANNEL, slug: SLUG, authorId: author, threadKey: "1.000", origin: "slack_foreground", engine }),
      CG_APPROVAL_SECRET: secret,
      CG_PORT: String(port),
      CG_FS_ROOT: path.dirname(realpathSync(os.tmpdir())), // covers the scratch root and the custom work folder
      CG_WORKSPACE_DIR: DEFAULT_WORKSPACE_ROOT,
      HOME: ISOLATED_HOME,
    },
  });
  const client = new Client({ name: "mcp-control-plane-test", version: "1.0.0" }, { capabilities: {} });
  return { client, transport };
}

async function withGateway(options, fn) {
  const { client, transport } = gatewayClient(options);
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}

const resultText = (r) => r.content?.map((i) => i.text || "").join("\n") || "";
const approvalReceipt = /Human approval was received before this tool executed/;
const awaitingCard = /awaiting approval \(request .*\)\. The exact change is saved with no deadline/;

test("organization skill removal audits actual changes with trusted admin identity and no approval card", async () => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  const { grantSkillsToOrg } = await import("../src/gateway/skills/authoring.js");
  const { getOrgAccessGrants } = await import("../src/config/settings.js");
  const { readEvents } = await import("../src/util/logger.js");
  const original = getOrgAccessGrants();
  try {
    for (const engine of ["claude", "codex"]) {
      const author = `U_ORG_AUDIT_${engine.toUpperCase()}`;
      const name = `audit-org-remove-${engine}`;
      await setUser(author, { approved: true, isAdmin: true });
      putSkillRevision({ slug: name, ownerKind: "local", visibility: "org", createdBy: author,
        files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Audit fixture\n---\nPRIVATE_ORG_BODY_NOT_AUDIT_DATA\n` }] });
      grantSkillsToOrg([name]);
      const receipts = () => readEvents({ limit: 1000 }).filter((e) => e.event === "skill_revoked" && e.author === author);
      approvalRequests.length = 0;
      await withGateway({ author, engine }, async (client) => {
        const remove = () => client.callTool({ name: "skill_grants", arguments: { action: "remove", scope: "organization", slugs: [name, name, "absent-org-audit"] } });
        await setUser(author, { isAdmin: false });
        assert.match(resultText(await remove()), /Only admins/);
        assert.ok(getOrgAccessGrants().skills.includes(name));
        assert.equal(receipts().length, 0);
        await setUser(author, { isAdmin: true });
        await remove();
        assert.ok(!getOrgAccessGrants().skills.includes(name));
        const events = receipts();
        assert.equal(events.length, 1, "persisted organization removal must have a durable audit receipt");
        assert.deepEqual(events[0].skills, [name]);
        assert.equal(events[0].scope, "organization");
        assert.equal(events[0].author, author);
        assert.equal(events[0].channel, CHANNEL);
        assert.equal(events[0].slug, SLUG);
        assert.equal(events[0].source, "gateway-mcp");
        assert.ok(!JSON.stringify(events).includes("PRIVATE_ORG_BODY_NOT_AUDIT_DATA"));
        await remove();
        assert.equal(receipts().length, 1, "absent organization grants are not audited as a new removal");
        assert.equal(approvalRequests.length, 0, "organization removal remains automatic for a verified admin");
      });
    }
  } finally {
    saveSettings({ accessGrants: original });
  }
});

test("personal skill grant mutations leave one trusted audit receipt, excluding no-ops and denials", async () => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  const { getUser } = await import("../src/config/store.js");
  const { readEvents } = await import("../src/util/logger.js");
  const contentMarker = "PRIVATE_SKILL_BODY_NOT_AUDIT_DATA";
  for (const engine of ["claude", "codex"]) {
    const author = `U_PERSONAL_AUDIT_${engine.toUpperCase()}`;
    const names = [`audit-personal-one-${engine}`, `audit-personal-two-${engine}`];
    const foreign = `audit-foreign-${engine}`;
    await setUser(author, { approved: true, isAdmin: false, skills: [] });
    for (const name of [...names, foreign]) putSkillRevision({
      slug: name, ownerKind: "local", visibility: name === foreign ? "personal" : "org",
      createdBy: name === foreign ? "U_OTHER_OWNER" : "U_CTRL_ADMIN",
      files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Audit fixture\n---\n${contentMarker}\n` }],
    });
    const receipts = () => readEvents({ limit: 1000 }).filter((e) => e.event === "user_skills_updated" && e.user === author);
    approvalRequests.length = 0;
    await withGateway({ author, engine }, async (client) => {
      const call = (verb, slugs) => client.callTool({ name: "skill_grants", arguments: { action: verb, scope: "personal", slugs } });
      await call("add", [...names, names[0]]);
      assert.deepEqual((await getUser(author)).skills, names);
      let events = receipts();
      assert.equal(events.length, 1, "persisted personal grant must have a durable audit receipt");
      assert.deepEqual(events[0].added, names);
      assert.deepEqual(events[0].removed, []);
      await call("add", [names[0]]);
      await call("add", [foreign]);
      assert.equal(receipts().length, 1, "duplicate and foreign-scope requests do not claim a mutation");
      assert.deepEqual((await getUser(author)).skills, names);
      await call("remove", [names[0], "unknown-audit-skill"]);
      assert.deepEqual((await getUser(author)).skills, [names[1]]);
      events = receipts();
      assert.equal(events.length, 2);
      assert.deepEqual(events[0].added, []);
      assert.deepEqual(events[0].removed, [names[0]]);
      await call("remove", [names[0]]);
      assert.equal(receipts().length, 2, "removing an absent grant is not audited as a change");
      await setUser(author, { approved: false });
      assert.match(resultText(await call("add", [names[0]])), /Only approved members/);
      assert.equal(receipts().length, 2);
      await setUser(author, { approved: true });
      await call("remove", [names[1]]);
      assert.deepEqual((await getUser(author)).skills, []);
      events = receipts();
      assert.equal(events.length, 3);
      for (const event of events) {
        assert.equal(event.author, author);
        assert.equal(event.user, author);
        assert.equal(event.channel, CHANNEL);
        assert.equal(event.slug, SLUG);
        assert.equal(event.source, "gateway-mcp");
      }
      assert.ok(!JSON.stringify(events).includes(contentMarker), "audit contains grant names, never skill contents");
      assert.equal(approvalRequests.length, 0, "personal grants remain self-service");
    });
  }
});

test("both engines keep ordinary schedules automatic and persist sudo work only after an admin approval", async () => {
  const { listForChannel } = await import("../src/config/schedules.js");
  for (const engine of ["claude", "codex"]) {
    approvalRequests.length = 0;
    approvalResponse = { allow: false, pending: true, approvalId: `sudo-schedule-${engine}` };
    await withGateway({ engine }, async (client) => {
      const plain = await client.callTool({ name: "create_schedule", arguments: { in_minutes: 60, prompt: "Ordinary scheduled check" } });
      assert.match(resultText(plain), /scheduled/);
      assert.equal(approvalRequests.length, 0, "ordinary schedules remain automatic");
      const count = listForChannel(CHANNEL).length;
      const sudo = await client.callTool({ name: "create_schedule", arguments: { in_minutes: 60, prompt: "Explicit host check", sudo: true } });
      assert.match(resultText(sudo), awaitingCard);
      assert.equal(listForChannel(CHANNEL).length, count, "pending approval cannot create host work");
    });
    assert.equal(approvalRequests.length, 1);
    const request = approvalRequests[0].body;
    assert.equal(request.requiredTier, "admin");
    assert.match(request.toolInput.details, /gateway HOST with permission bypass/);
    const denied = await applySaved(request, "U_CTRL_MEMBER");
    assert.equal(denied.ok, false);
    const approved = await applySaved(request, "U_CTRL_ADMIN");
    assert.equal(approved.ok, true, approved.error);
    const schedule = listForChannel(CHANNEL).at(-1);
    assert.equal(schedule.sudo, true);
    assert.equal(schedule.createdBy, "U_CTRL_ADMIN");
    approvalRequests.length = 0;
    await withGateway({ engine, author: "U_CTRL_MEMBER" }, async (client) => {
      const denied = await client.callTool({ name: "update_schedule", arguments: { id: schedule.id, execution_visibility: "silent", expected_prompt: schedule.prompt } });
      assert.match(resultText(denied), /Only admins/);
    });
    assert.equal(approvalRequests.length, 0, "non-admin sudo edits never post approval cards");
    await withGateway({ engine }, async (client) => {
      const pending = await client.callTool({ name: "update_schedule", arguments: { id: schedule.id, execution_visibility: "silent", expected_prompt: schedule.prompt } });
      assert.match(resultText(pending), awaitingCard);
    });
    assert.equal(approvalRequests.length, 1);
    assert.equal(listForChannel(CHANNEL).at(-1).executionVisibility, "visible");
    assert.equal((await applySaved(approvalRequests[0].body, "U_CTRL_ADMIN")).ok, true);
    assert.equal(listForChannel(CHANNEL).at(-1).executionVisibility, "silent");
    approvalRequests.length = 0;
    await withGateway({ engine }, async (client) => {
      const reduced = await client.callTool({ name: "update_schedule", arguments: { id: schedule.id, sudo: false } });
      assert.match(resultText(reduced), /^Updated/);
    });
    assert.equal(approvalRequests.length, 0, "returning to the container needs no approval");
    assert.equal(listForChannel(CHANNEL).at(-1).sudo, false);
    await withGateway({ engine }, async (client) => {
      const pending = await client.callTool({ name: "update_schedule", arguments: { id: schedule.id, sudo: true, expected_prompt: schedule.prompt } });
      assert.match(resultText(pending), awaitingCard);
    });
    const { updateSchedule } = await import("../src/config/schedules.js");
    updateSchedule(schedule.id, { prompt: "Changed while the sudo approval was pending" });
    const stale = await applySaved(approvalRequests[0].body, "U_CTRL_ADMIN");
    assert.equal(stale.ok, false, "a stale host approval cannot authorize replacement instructions");
    assert.equal(listForChannel(CHANNEL).at(-1).sudo, false);
  }
});

// Apply a saved control-plane approval the way the daemon does on a click (server.js): in-process,
// as the original requester, through the same gateway MCP server a turn uses. The stdio child
// above only POSTs the exact action to the stub; this is the other half.
const { executeControlPlaneApproval, setControlPlaneInvoker, CONTROL_PLANE_ACTION } = await import("../src/gateway/control-plane-approvals.js");
const { createGatewayMcpServer: createInProcessServer, ctxFromClaims: ctxForSaved, createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
setControlPlaneInvoker(async ({ tool, args, channelId, slug, authorId, threadKey, approvedBy }) => {
  const ctx = ctxForSaved({ channelId, slug, authorId, threadKey, approvedBy, origin: "approval", principalTrusted: true, toolset: "full" }, { daemon: createDirectDaemonIpc({}) });
  return createInProcessServer(ctx).invokeApproved(tool, args);
});
let savedSeq = 0;
async function applySaved(body, decidedBy) {
  const action = body.durableAction;
  assert.equal(action?.kind, CONTROL_PLANE_ACTION, "the request carried a saved control-plane action");
  return executeControlPlaneApproval({ id: `saved-${++savedSeq}`, status: "executing", channelId: action.channelId, slug: action.slug, authorId: action.authorId, decidedBy, action });
}

test("both engine contexts save exact instruction updates and return pending without writing", async () => {
  for (const engine of ["claude", "codex"]) {
    approvalRequests.length = 0;
    approvalResponse = { allow: false, pending: true, approvalId: `instruction-${engine}` };
    const rule = `- Use the ${engine} acceptance marker in test summaries.`;
    const file = path.join(DEFAULT_WORKDIR, "CLAUDE.md");
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    await withGateway({ engine }, async (client) => {
      const result = await client.callTool({ name: "update_channel_instructions", arguments: { text: `${" ".repeat(3000)}${rule}\n` } });
      assert.match(resultText(result), /no deadline.*survives gateway restarts/);
      assert.match(resultText(result), /Nothing has changed yet/);
      assert.doesNotMatch(resultText(result), approvalReceipt);
    });
    assert.equal(approvalRequests.length, 1);
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, before);
    const action = approvalRequests[0].body.durableAction;
    assert.equal(action.kind, "channel_instructions");
    assert.equal(action.text, rule);
    assert.equal(action.mode, "append");
    assert.equal(action.workDir, DEFAULT_WORKDIR);
    assert.equal(action.channelId, CHANNEL);
    assert.equal(action.authorId, "U_CTRL_ADMIN");
    assert.match(action.fingerprint, /^[a-f0-9]{64}$/);
    assert.ok(approvalRequests[0].body.toolInput.details.length < 2800, "preview uses the exact normalized text, not hidden leading whitespace");
    assert.match(approvalRequests[0].body.toolInput.details, new RegExp(rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("instruction replacement is an admin's call and applies at once, quoted in the reply; oversized rules never post", async () => {
  // Operator decision 2026-10-07: replacing the whole section is channel-scoped and visible, so it
  // is automatic for an admin — the handler makes the model quote the complete new text in the
  // thread instead of parking it on a card. Appending stays a durable card anyone here approves.
  approvalRequests.length = 0;
  approvalResponse = { allow: false, pending: true, approvalId: "replacement" };
  await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
    const denied = await client.callTool({ name: "update_channel_instructions", arguments: { text: "replacement", mode: "replace" } });
    assert.match(resultText(denied), /Only admins can replace/);
  });
  assert.equal(approvalRequests.length, 0);
  const file = path.join(DEFAULT_WORKDIR, "CLAUDE.md");
  await withGateway({}, async (client) => {
    const replaced = await client.callTool({ name: "update_channel_instructions", arguments: { text: "- Replacement rule for the whole section.", mode: "replace" } });
    assert.match(resultText(replaced), /Replaced this channel's standing instructions/);
    assert.match(resultText(replaced), /Quote the complete new instructions in your reply/);
    assert.doesNotMatch(resultText(replaced), approvalReceipt);
    assert.equal(approvalRequests.length, 0, "an admin's replacement posts no card");
    assert.match(readFileSync(file, "utf8"), /Replacement rule for the whole section\./);
    const oversized = await client.callTool({ name: "update_channel_instructions", arguments: { text: "x".repeat(2401) } });
    assert.match(resultText(oversized), /at most 2400/);
  });
  assert.equal(approvalRequests.length, 0);
});

test("leaving Admin mode for Read-only goes through an admin's card, under the new key and the older tool name alike, and the applied card lands Read-only", async () => {
  const original = await getChannelMeta(SLUG);
  try {
    await saveChannelMeta(SLUG, { ...original, adminMode: true, allowBash: true, autoMode: false });
    approvalRequests.length = 0;
    approvalResponse = { allow: false, pending: true, approvalId: "bash-off-1" };
    await withGateway({}, async (client) => {
      const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "read" } });
      assert.match(resultText(result), awaitingCard);
      assert.match(resultText(result), /Nothing has changed yet/);
      // The older name (shell access off) is the same change and the same card.
      assert.match(resultText(await client.callTool({ name: "set_channel_bash", arguments: { enabled: false } })), awaitingCard);
    });
    assert.equal((await getChannelMeta(SLUG)).adminMode, true, "nothing changes before the click");
    assert.equal(approvalRequests.length, 2, "the card is posted, not a refusal that names a card that never comes");
    assert.deepEqual(approvalRequests[1].body.durableAction.args, approvalRequests[0].body.durableAction.args);
    const body = approvalRequests[0].body;
    assert.equal(body.requiredTier, "admin");
    assert.match(body.toolInput.details, /LEAVES Admin mode/);
    assert.deepEqual([body.durableAction.tool, body.durableAction.args, body.durableAction.tier], ["change_setting", { key: "posture.mode", value: "read" }, "admin"]);
    const applied = await applySaved(body, "U_CTRL_ADMIN");
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const stored = await getChannelMeta(SLUG);
    assert.deepEqual([stored.adminMode, stored.allowBash, Boolean(stored.autoMode)], [false, false, false], "Read-only");
    // Outside Admin mode the same call is automatic: no card.
    approvalRequests.length = 0;
    await withGateway({}, async (client) => {
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "worker" } })), /Bash \+ file edits ON/);
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "read" } })), /Bash preset OFF/);
      // A request that changes nothing posts no card either, and says so.
      assert.equal(resultText(await client.callTool({ name: "set_channel_admin_mode", arguments: { enabled: false } })), "Nothing changed: this conversation already has that.");
    });
    assert.equal(approvalRequests.length, 0);
  } finally {
    await saveChannelMeta(SLUG, original);
  }
});

test.before(async () => {
  await setUser("U_CTRL_ADMIN", { name: "Ctrl Admin", approved: true, isAdmin: true });
  await setUser("U_CTRL_MEMBER", { name: "Ctrl Member", approved: true, isAdmin: false });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, allowBash: false, adminMode: false });
});

test("a surviving card is durable: the exact call is saved, never applied inline, and a refusal leaves state untouched", async () => {
  approvalRequests.length = 0;
  approvalResponse = { allow: false, reason: "Denied by <@U_CTRL_ADMIN>" };
  await withGateway({}, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    assert.match(resultText(result), /Couldn't save the approval for `change_setting` for `posture.mode`/);
    assert.match(resultText(result), /Denied by <@U_CTRL_ADMIN>/);
    assert.doesNotMatch(resultText(result), approvalReceipt);
  });
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false, "the refused change must not persist");
  assert.equal(approvalRequests.length, 1);
  const req = approvalRequests[0];
  assert.equal(req.secret, "ctrl-test-secret");
  assert.equal(req.body.approvalType, "agent"); // never auto-approved — auto mode can't bypass
  assert.equal(req.body.toolName, "change_setting");
  assert.match(req.body.toolInput.details, /ADMIN MODE/);
  assert.equal(req.body.requiredTier, "admin");
  assert.deepEqual({ kind: req.body.durableAction.kind, tool: req.body.durableAction.tool, args: req.body.durableAction.args, tier: req.body.durableAction.tier, authorId: req.body.durableAction.authorId },
    { kind: CONTROL_PLANE_ACTION, tool: "change_setting", args: { key: "posture.mode", value: "admin" }, tier: "admin", authorId: "U_CTRL_ADMIN" });

  // A pending answer parks the call with no deadline and no change.
  approvalRequests.length = 0;
  approvalResponse = { allow: false, pending: true, approvalId: "admin-mode-1" };
  await withGateway({}, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    assert.match(resultText(result), awaitingCard);
    assert.match(resultText(result), /when a gateway admin clicks Approve/);
    assert.match(resultText(result), /Nothing has changed yet/);
  });
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
  assert.equal(approvalRequests.length, 1);
});

test("channel settings are automatic for whoever holds their authority — admins; a channel's mode and options are never a manager's", async () => {
  approvalRequests.length = 0;
  approvalResponse = { allow: false, reason: "no card may be posted" };
  const original = await getChannelMeta(SLUG);
  try {
    await withGateway({}, async (client) => {
      const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "worker" } });
      assert.match(resultText(result), /Bash \+ file edits ON/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.network", value: "on" } })), /✅/);
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "read" } })), /✅/);
      assert.match(resultText(await client.callTool({ name: "set_channel_network", arguments: { enabled: false } })), /✅/);
    });
    assert.equal(approvalRequests.length, 0, "an admin's channel settings post no card");
    // This fixture row predates the members default (no manageAccess stored → admins only).
    await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "worker" } })), /Only admins can run `change_setting` for `posture.mode`/);
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.network", value: "on" } })), /Only admins/);
    });
    assert.equal((await getChannelMeta(SLUG))?.allowBash, false);
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), manageAccess: "members" });
    // A channel manager no longer changes the mode or Auto (src/gateway/settings/posture.ts), and
    // the two tools are an organization admin's: the gate refuses them before anything else.
    await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "worker" } })), /Only admins can run `change_setting` for `posture.mode`/);
      assert.match(resultText(await client.callTool({ name: "change_setting", arguments: { key: "posture.auto", value: "on" } })), /Only admins can run `change_setting` for `posture.auto`/);
    });
    assert.equal((await getChannelMeta(SLUG))?.allowBash, false);
    assert.equal(Boolean((await getChannelMeta(SLUG))?.autoMode), false);
    assert.equal(approvalRequests.length, 0, "a refused manager's request posts no card either");
  } finally {
    await saveChannelMeta(SLUG, original);
  }
});

test("a saved control-plane approval is applied on the click, as the requester, by whoever holds its tier", async () => {
  approvalRequests.length = 0;
  approvalResponse = { allow: false, pending: true, approvalId: "admin-mode-2" };
  await withGateway({}, async (client) => {
    await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
  });
  const [req] = approvalRequests;
  // A member's click does not count for an admin-tier card; neither does a lapsed admin.
  const bystander = await applySaved(req.body, "U_CTRL_MEMBER");
  assert.equal(bystander.ok, false);
  assert.match(bystander.error, /Only a gateway admin can approve this/);
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
  await setUser("U_CTRL_ADMIN", { name: "Ctrl Admin", approved: true, isAdmin: false });
  try {
    const lapsed = await applySaved(req.body, "U_CTRL_ADMIN");
    assert.equal(lapsed.ok, false);
    assert.match(lapsed.error, /no longer an admin/);
  } finally {
    await setUser("U_CTRL_ADMIN", { name: "Ctrl Admin", approved: true, isAdmin: true });
  }
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
  // The admin's click applies exactly the saved call.
  const applied = await applySaved(req.body, "U_CTRL_ADMIN");
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.completed, true);
  assert.match(applied.message, /Admin mode ON/);
  assert.equal((await getChannelMeta(SLUG))?.adminMode, true);
  // The admin UI's session is an admin; a tampered row is refused.
  assert.equal((await applySaved({ ...req.body, durableAction: { ...req.body.durableAction, args: { key: "posture.mode", value: "read" } } }, "admin UI")).ok, true);
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
  const tampered = await executeControlPlaneApproval({ id: "x", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: "U_CTRL_MEMBER", decidedBy: "U_CTRL_ADMIN", action: { ...req.body.durableAction } });
  assert.equal(tampered.ok, false);
  assert.match(tampered.error, /Invalid saved control-plane approval/);
  const notControlPlane = await executeControlPlaneApproval({ id: "y", status: "executing", channelId: CHANNEL, slug: SLUG, authorId: "U_CTRL_ADMIN", decidedBy: "U_CTRL_ADMIN", action: { ...req.body.durableAction, tool: "list_schedules" } });
  assert.equal(notControlPlane.ok, false);
  assert.match(notControlPlane.error, /not a control-plane tool/);
});

test("memory search and read handlers use the injected MCP text formatter", async () => {
  mkdirSync(DEFAULT_WORKDIR, { recursive: true });
  writeFileSync(path.join(DEFAULT_WORKDIR, "MEMORY.md"), "# Channel memory\n\nRelease workflow uses the canary fixture.\n");

  await withGateway({}, async (client) => {
    const search = await client.callTool({ name: "search_channel_memory", arguments: { query: "canary fixture" } });
    assert.match(resultText(search), /MEMORY\.md/);
    assert.doesNotMatch(resultText(search), /text is not defined/);

    const read = await client.callTool({ name: "read_channel_memory", arguments: { source: "MEMORY.md" } });
    assert.match(resultText(read), /Release workflow uses the canary fixture/);
    assert.doesNotMatch(resultText(read), /text is not defined/);
  });
});

test("a member's own connector token is self-service: no card, and the value never leaves the handler", async () => {
  approvalRequests.length = 0;
  approvalResponse = { allow: false, reason: "no card may be posted" };
  await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
    const result = await client.callTool({ name: "set_my_composio_token", arguments: { token: "sk-super-secret-value" } });
    // A shared channel: the settings layer refuses a key where others read it, in its own words,
    // without a card (src/gateway/settings/personal.ts); the person's direct message stores it.
    assert.match(resultText(result), /only where nobody else sees it/);
    assert.doesNotMatch(resultText(result), /sk-super-secret-value/);
    assert.doesNotMatch(resultText(result), approvalReceipt);
    assert.match(resultText(await client.callTool({ name: "clear_my_composio_token", arguments: {} })), /✅|Removed|removed/);
  });
  assert.equal(approvalRequests.length, 0);
});

test("an unreachable approval endpoint fails closed", async () => {
  approvalRequests.length = 0;
  await withGateway({ port: 1 }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    // An unreachable daemon now refuses one step EARLIER: the stdio server cannot confirm the
    // run's liveness (security audit batch 5), so the call never reaches the approval card.
    assert.match(resultText(result), /could not confirm that this run is still live/i);
    assert.doesNotMatch(resultText(result), approvalReceipt);
  });
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
  assert.equal(approvalRequests.length, 0);

  // A daemon that confirms liveness but whose approval endpoint breaks still fails closed at the card.
  const broken = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/internal/capability") { res.setHeader("Content-Type", "application/json"); return res.end('{"ok":true}'); }
      res.socket.destroy();
    });
  });
  await new Promise((resolve) => broken.listen(0, "127.0.0.1", resolve));
  try {
    await withGateway({ port: broken.address().port }, async (client) => {
      const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
      assert.match(resultText(result), /Couldn't save the approval/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
    });
  } finally {
    await new Promise((resolve) => broken.close(resolve));
  }
  assert.equal((await getChannelMeta(SLUG))?.adminMode, false);
});

test("update_gateway is automatic for an admin in every mode and stays admin-only", async () => {
  const reserved = reserveUpdate({ root: scratch, source: "approval-policy-test" });
  assert.equal(reserved.ok, true);
  try {
    approvalResponse = { allow: false, reason: "no card may be posted" };

    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: false, autoMode: false });
    approvalRequests.length = 0;
    await withGateway({ engine: "claude" }, async (client) => {
      const result = await client.callTool({ name: "update_gateway", arguments: {} });
      assert.match(resultText(result), /already active/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
    });
    assert.equal(approvalRequests.length, 0, "read mode no longer posts a card for an admin");

    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: true, autoMode: false });
    approvalRequests.length = 0;
    await withGateway({ engine: "claude" }, async (client) => {
      const result = await client.callTool({ name: "update_gateway", arguments: {} });
      assert.match(resultText(result), /already active/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
    });
    assert.equal(approvalRequests.length, 0, "Admin mode starts without the extra card");

    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: false, autoMode: true });
    approvalRequests.length = 0;
    await withGateway({ engine: "codex" }, async (client) => {
      const result = await client.callTool({ name: "update_gateway", arguments: {} });
      assert.match(resultText(result), /already active/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
    });
    assert.equal(approvalRequests.length, 0, "Auto mode starts without the extra card");

    approvalRequests.length = 0;
    await withGateway({ author: "U_CTRL_MEMBER", engine: "codex" }, async (client) => {
      const result = await client.callTool({ name: "update_gateway", arguments: {} });
      assert.match(resultText(result), /Only admins/i);
    });
    assert.equal(approvalRequests.length, 0, "non-admin callers remain refused without approval spam");
  } finally {
    releaseUpdate({ root: scratch, owner: reserved.owner });
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: false, autoMode: false });
  }
});

test("both engine MCP contexts refuse managed updates for a free license", async () => {
  try {
    testLicenseEnv({ tier: "free" });
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: true });
    for (const engine of ["claude", "codex"]) {
      await withGateway({ engine }, async (client) => {
        const result = await client.callTool({ name: "update_gateway", arguments: {} });
        assert.match(resultText(result), /Enterprise/);
        assert.match(resultText(result), /manually/);
      });
    }
  } finally {
    testLicenseEnv();
    await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), adminMode: false });
  }
});

test("restart_gateway is automatic for an admin in every mode and stays admin-only", async () => {
  const original = await getChannelMeta(SLUG);
  restartResponse = { ok: true, id: "restart-test", waitMs: 300_000, pollMs: 30_000 };
  try {
    approvalResponse = { allow: false, reason: "no card may be posted" };
    await saveChannelMeta(SLUG, { ...original, adminMode: false, autoMode: false });
    approvalRequests.length = 0;
    await withGateway({}, async (client) => {
      const result = await client.callTool({ name: "restart_gateway", arguments: {} });
      assert.match(resultText(result), /Safe restart queued/i);
    });
    assert.deepEqual(approvalRequests.map((request) => request.url), ["/internal/restart"], "read mode: a safe restart drains work and needs no card");

    await saveChannelMeta(SLUG, { ...original, adminMode: true, autoMode: false });
    approvalRequests.length = 0;
    await withGateway({}, async (client) => {
      const result = await client.callTool({ name: "restart_gateway", arguments: {} });
      assert.match(resultText(result), /Safe restart queued/i);
    });
    assert.deepEqual(approvalRequests.map((request) => request.url), ["/internal/restart"]);

    approvalRequests.length = 0;
    await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
      const result = await client.callTool({ name: "restart_gateway", arguments: {} });
      assert.match(resultText(result), /Only admins/i);
    });
    assert.equal(approvalRequests.length, 0);
  } finally {
    await saveChannelMeta(SLUG, original);
  }
});

test("read-only tools and memory writes in default or custom workdirs never hit the approval endpoint", async () => {
  approvalRequests.length = 0;
  approvalResponse = { allow: false, reason: "should never be asked" };
  const original = await getChannelMeta(SLUG);
  try {
    await saveChannelMeta(SLUG, { ...original, workDir: "" });
    await withGateway({}, async (client) => {
      await client.callTool({ name: "list_schedules", arguments: {} });
      await client.callTool({ name: "list_channel_mcps", arguments: {} });
      await client.callTool({ name: "get_channel_workdir", arguments: {} });
      const result = await client.callTool({ name: "update_channel_memory", arguments: { action: "add", text: "- default-workdir fact" } });
      assert.match(resultText(result), /Memory updated/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
      assert.match(resultText(result), new RegExp(DEFAULT_WORKDIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.doesNotMatch(resultText(result), new RegExp(ISOLATED_HOME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });

    await saveChannelMeta(SLUG, { ...original, workDir: CUSTOM_WORKDIR });
    await withGateway({}, async (client) => {
      const result = await client.callTool({ name: "update_channel_memory", arguments: { action: "add", text: "- custom-workdir fact" } });
      assert.match(resultText(result), /Memory updated/i);
      assert.doesNotMatch(resultText(result), approvalReceipt);
      assert.match(resultText(result), new RegExp(CUSTOM_WORKDIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });
  } finally {
    await saveChannelMeta(SLUG, original);
  }
  assert.equal(approvalRequests.length, 0);
});

test("an unauthorized caller gets the handler refusal, not an approval card", async () => {
  approvalRequests.length = 0;
  await withGateway({ author: "U_CTRL_MEMBER" }, async (client) => {
    const result = await client.callTool({ name: "change_setting", arguments: { key: "posture.mode", value: "admin" } });
    assert.match(resultText(result), /Only admins/i);
  });
  assert.equal(approvalRequests.length, 0, "no approval spam for callers who could never pass authz");
});

test("both engine contexts: a non-manager's own SSH access waits for a manager's card; managers, admins and other-user changes stay automatic", async () => {
  const original = await getChannelMeta(SLUG);
  const { readEvents } = await import("../src/util/logger.js");
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ssh-self-service-fixture";
  const GUEST = "U_CTRL_SSH_GUEST";
  await setUser(GUEST, { name: "Ctrl Guest", approved: false, isAdmin: false });
  try {
    for (const engine of ["claude", "codex"]) {
      // ── A member who does not manage the channel: the exact call is saved, nothing is granted.
      approvalRequests.length = 0;
      approvalResponse = { allow: false, pending: true, approvalId: `ssh-own-${engine}` };
      await saveChannelMeta(SLUG, { ...original, sshUsers: [], manageAccess: "admins" });
      await withGateway({ author: "U_CTRL_MEMBER", engine }, async client => {
        const registered = await client.callTool({ name: "add_my_ssh_key", arguments: { public_key: publicKey } });
        assert.match(resultText(registered), /Registered your ED25519 key/);
        assert.match(resultText(registered), /anyone else's request is saved and one of this channel's managers \(or an admin\) approves it on a card/);
        assert.equal(approvalRequests.length, 0, `${engine}: registering a key opens nothing and asks nobody`);
        const asked = await client.callTool({ name: "grant_channel_ssh", arguments: {} });
        assert.match(resultText(asked), awaitingCard);
        assert.match(resultText(asked), /applies it when one of this channel's managers \(or an admin\) clicks Approve/);
        assert.match(resultText(asked), /Nothing has changed yet/);
        assert.doesNotMatch(resultText(asked), /may now SSH/);
        assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, [], `${engine}: nothing is granted before the click`);
        // A grant for somebody else is still refused outright, with no card.
        const other = await client.callTool({ name: "grant_channel_ssh", arguments: { user: "U_CTRL_ADMIN" } });
        assert.match(resultText(other), /Only this channel's managers/);
      });
      assert.equal(approvalRequests.length, 1, `${engine}: one card for the member's own request`);
      const request = approvalRequests[0].body;
      assert.equal(request.toolName, "grant_channel_ssh");
      assert.equal(request.approvalType, "agent", "never auto-approved: Auto mode cannot answer this card");
      assert.equal(request.requiredTier, "manage");
      assert.equal(request.authorId, "U_CTRL_MEMBER");
      assert.match(request.toolInput.details, /^Give Ctrl Member SSH access to THIS channel's container\?/);
      assert.deepEqual({ kind: request.durableAction.kind, tool: request.durableAction.tool, args: request.durableAction.args, tier: request.durableAction.tier, requesterTier: request.durableAction.requesterTier, authorId: request.durableAction.authorId },
        { kind: "control_plane", tool: "grant_channel_ssh", args: {}, tier: "manage", requesterTier: "", authorId: "U_CTRL_MEMBER" });
      // The requester's own click, and another member's, are not a manager's.
      for (const clicker of ["U_CTRL_MEMBER", GUEST]) {
        const refused = await applySaved(request, clicker);
        assert.equal(refused.ok, false);
        assert.match(refused.error, /Only one of this channel's managers \(or an admin\) can approve this/);
      }
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);
      // A manager's click applies the saved call as the requester and names who approved.
      const applied = await applySaved(request, "U_CTRL_ADMIN");
      assert.equal(applied.ok, true, applied.error);
      assert.match(applied.message, /@Ctrl Member may now SSH/);
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, ["U_CTRL_MEMBER"]);
      const receipt = readEvents({ limit: 50 }).find((event) => event.event === "ssh_self_grant_approved" && event.slug === SLUG);
      assert.equal(receipt?.author, "U_CTRL_MEMBER");
      assert.equal(receipt?.approvedBy, "U_CTRL_ADMIN");

      // ── Already granted: nothing to approve. Removing one's own access is immediate, and getting
      // it back asks again — a past approval is not a standing one.
      approvalRequests.length = 0;
      await withGateway({ author: "U_CTRL_MEMBER", engine }, async client => {
        for (const args of [{}, { user: "U_CTRL_MEMBER" }, { user: "<@U_CTRL_MEMBER|member>" }]) {
          assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: args })), /already has SSH access/);
        }
        assert.equal(approvalRequests.length, 0, `${engine}: no card when nothing would change`);
        assert.match(resultText(await client.callTool({ name: "revoke_channel_ssh", arguments: {} })), /revoked here/);
        assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);
        assert.equal(approvalRequests.length, 0, `${engine}: removing one's own access never asks`);
        assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: { user: "<@U_CTRL_MEMBER|member>" } })), awaitingCard);
        assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);
      });
      assert.equal(approvalRequests.length, 1);
      // The requester lost access before anyone clicked: the saved call applies nothing.
      await saveChannelMeta(SLUG, { ...(await getChannelMeta(SLUG)), access: "admins" });
      const lapsed = await applySaved(approvalRequests[0].body, "U_CTRL_ADMIN");
      assert.equal(lapsed.ok, false);
      assert.match(lapsed.error, /requester is no longer authorized in this channel/);
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);

      // ── A gateway that does not answer "pending" never falls through to the grant.
      approvalRequests.length = 0;
      approvalResponse = { allow: true };
      await saveChannelMeta(SLUG, { ...original, sshUsers: [], manageAccess: "admins" });
      await withGateway({ author: "U_CTRL_MEMBER", engine }, async client => {
        assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: {} })), /Couldn't save the approval for `grant_channel_ssh`/);
      });
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);

      // ── A person on the channel's list who is not an approved user is not admitted, so they
      // cannot even ask: no card is posted and nothing is granted.
      approvalRequests.length = 0;
      approvalResponse = { allow: false, pending: true, approvalId: `ssh-guest-${engine}` };
      await saveChannelMeta(SLUG, { ...original, sshUsers: [], manageAccess: "members", allowedUsers: [GUEST] });
      await withGateway({ author: GUEST, engine }, async client => {
        assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: {} })), /You are not allowed in this channel\. No approval card was posted and nothing was changed/);
      });
      assert.equal(approvalRequests.length, 0);
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);
      // There an approved member IS a manager: their own access is immediate.
      approvalRequests.length = 0;
      approvalResponse = { allow: false, reason: "a manager's own access must not ask" };
      await withGateway({ author: "U_CTRL_MEMBER", engine }, async client => {
        const granted = await client.callTool({ name: "grant_channel_ssh", arguments: {} });
        assert.match(resultText(granted), /may now SSH/);
        assert.doesNotMatch(resultText(granted), approvalReceipt);
        assert.match(resultText(await client.callTool({ name: "revoke_channel_ssh", arguments: {} })), /revoked here/);
      });
      assert.equal(approvalRequests.length, 0, `${engine}: a channel manager's own access is automatic`);

      // ── An admin: their own access and a grant for someone else are automatic (2026-10-07).
      await saveChannelMeta(SLUG, { ...original, sshUsers: [], manageAccess: "admins" });
      await withGateway({ engine }, async client => {
        assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: {} })), /may now SSH/);
        assert.match(resultText(await client.callTool({ name: "grant_channel_ssh", arguments: { user: "U_CTRL_MEMBER" } })), /may now SSH/);
        assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, ["U_CTRL_ADMIN", "U_CTRL_MEMBER"]);
        assert.match(resultText(await client.callTool({ name: "revoke_channel_ssh", arguments: { user: "U_CTRL_MEMBER" } })), /revoked/);
        assert.match(resultText(await client.callTool({ name: "revoke_channel_ssh", arguments: {} })), /revoked/);
      });
      assert.equal(approvalRequests.length, 0, `${engine}: an admin's own access and a manager's grant for someone else are automatic`);
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);

      // ── Someone the channel does not admit is told so, and no manager is asked to approve it.
      await saveChannelMeta(SLUG, { ...original, sshUsers: [], access: "admins", allowedUsers: [] });
      await withGateway({ author: "U_CTRL_MEMBER", engine }, async client => {
        const refused = resultText(await client.callTool({ name: "grant_channel_ssh", arguments: {} }));
        assert.match(refused, /not allowed in this channel/);
        assert.match(refused, /No approval card was posted and nothing was changed/);
        const keys = await client.callTool({ name: "list_my_ssh_keys", arguments: {} });
        const fingerprint = resultText(keys).match(/SHA256:[A-Za-z0-9+/]+/)[0];
        assert.match(resultText(await client.callTool({ name: "remove_my_ssh_key", arguments: { key: fingerprint } })), /Removed your key/);
      });
      assert.equal(approvalRequests.length, 0);
      assert.deepEqual((await getChannelMeta(SLUG)).sshUsers, []);
    }
  } finally {
    approvalResponse = { allow: false, reason: "denied in test" };
    await saveChannelMeta(SLUG, original);
  }
});

test("every registered gateway tool is consciously classified as gated or open (drift tripwire)", async () => {
  // A NEW state-changing tool that nobody adds to CONTROL_PLANE ships approval-free by
  // omission. This inventory forces the classification to be a reviewed decision: an
  // unclassified tool fails here until it is added to exactly one of these lists.
  const GATED = new Set([
    "propose_thread_forks",
    "create_schedule", "update_schedule", // ordinary schedules return null; sudo work keeps an admin card
    "set_channel_vpn", "allow_channel_ssh_host", "allow_channel_private_host", "revoke_channel_private_host",
    "set_channel_workdir", "clear_channel_workdir", "set_channel_drive_folder", "clear_channel_drive_folder",
    "add_channel_folder", "remove_channel_folder", // an extra mount keeps a card; removing one narrows and is automatic

    "add_channel_mcps", "remove_channel_mcps", "update_channel_instructions",
    "update_gateway", "restart_gateway", "update_gateway_guide", "reset_gateway_guide",
    // this thread's harness, license, model and effort, the person's own settings, and the
    // conversation's mode, Auto, network, skill swapping and approved harnesses: the gate's authz is
    // per key (admins for mode/Auto/network/approved harnesses, managers for skill swapping), a card
    // only when the change enters or leaves Admin mode, and the settings layer decides the rest
    "change_setting",
    "set_my_reply_mentions", // own verified preference; automatic, handler rejects untrusted principals
    "set_my_voice_auto_start", // own verified preference; same contract as reply mentions
    "set_my_composio_token", "clear_my_composio_token",
    // environment secret scopes that are not the channel's: each changes which account future runs
    // authenticate as, and the organization one does it for every conversation at once
    "set_secret", "remove_secret",
    // hidden/readable and approved servers: readable hands containers the raw value, an approved
    // server is where the real value may go (src/gateway/secret-host-approvals.js)
    "set_secret_mode", "allow_secret_host",
    "set_license_key", "clear_license_key", // gateway-wide licensing state (src/ee/)
    // SSH grants for OTHER people retain the manager approval; own changes return null details.
    "grant_channel_ssh", "revoke_channel_ssh", "set_channel_agent_profile",
    "call_user", // rings the requester's iPhone only after their or an admin's explicit approval
    "send_agent_message", // lands in another channel on the requester's behalf: the requester confirms the exact text
    // skills platform: the ORGANIZATION tier (admin decisions, org grants, sources, governance,
    // moving a skill in or out of the shared library) and Git publishing keep their gate, per
    // action. skill_grants: an organization grant is an admin's, adding one keeps its card (channel
    // and personal scope are open: the gate entry admits anyone and the handler checks the author).
    // skill: create/update/delete are open (operator decision 2026-09-27, below); publish is a
    // manager's, set_scope and set_governance an admin's. skill_proposals: propose and list are
    // open; decide is an admin's card unless the owning channel decides its own skill's edit.
    // skill_templates: list/preview/apply are open; update is an admin's, with a card when adding.
    // skill_sources: every action an admin's; add keeps its card.
    "skill_grants", "skill", "skill_proposals", "skill_templates", "skill_sources",
    // Publishing bytes outside the gateway: a "share" link puts a channel file at an
    // unauthenticated URL for up to 48h and cannot be recalled once fetched. Its `details()`
    // returns null for the short machine-facing "upload" purpose, the same conditional shape
    // update_gateway/restart_gateway use for their admin-mode exception.
    "create_public_file_link",
    // Slack code channels: opening one creates a channel people are invited into and starts a
    // turn there (the requester confirms); archiving is a card anyone working there can approve.
    "open_code_channel", "archive_code_channel",
  ]);
  const OPEN = new Set([
    // read-only
    "get_channel_vpn_status", "query_channel_database", "list_available_mcps", "list_channel_mcps", "list_schedules", "get_schedule_runs", "list_folders",
    "get_channel_workdir", "list_channel_folders", "get_channel_drive_folder", "get_gateway_guide",
    "list_settings", // read-only: this thread, the person and the conversation; approvable licenses shown to admins only
    "workspace_list", "workspace_read", "workspace_search", "search_agents", "continue_agent_conversation", // continuing a human-started exchange: open, like answering in a thread
    "search_channel_memory", "read_channel_memory", // channel-scoped read-only retrieval
    // the person's own direct message or a channel thread (the daemon decides the reach from the
    // verified identity): what their Activity page shows them, its Done button, and their own
    // request into one of those threads — the person's message is the approval, so no card
    "list_my_conversations", "read_my_conversation", "mark_my_conversation_done", "send_to_my_conversation",
    "use_skill", // asks the LIVE turn how to honor a skill's preferred model; the turn decides, nothing is persisted here
    "get_license_status", // read-only; exposes the tier/limits and the key's last 4, never the key
    // Channel-level user API tokens: a verified person's OWN credential for THIS conversation, acting
    // as them with their live rank; listing/revoking others' needs manage (the handler enforces it).
    "create_api_token", "list_api_tokens", "revoke_api_token",
    // writes that land visibly in the current thread, or run inside normal confinement
    "slack_post_chart", "slack_post_table", "slack_upload_snippet",
    "slack_compose_reply", // validates + acknowledges only; the daemon renders the observed call under THIS thread's answer
    "slack_share_file", // one confined channel file into THIS thread, like the explorer's Share button
    "slack_list_create", "slack_list_add_item", "slack_list_update_item", "slack_list_info", "slack_list_items",
    "slack_channel_history", "slack_thread_replies", "conversation_history",
    "slack_download_file", // lands only in this thread's uploads/ folder, this channel's files only
    "conversation_download_file", // Teams twin: this conversation's message, allowed drives, this thread's uploads/
    "update_code_channel", // artifact tabs, context bar and title of the code channel the run is IN; refuses elsewhere
    "run_in_background", "run_agent_in_background", // shell kind has its own admin-click gate in background.js
    "request_approval", "permission_prompt", "report_progress", "ask_questions",
    "update_channel_memory", // operator decision 2026-08-07: memory is agent-owned, never approval-gated
    // Deleting work is a reduction; ordinary create/update calls conditionally skip their gate.
    "delete_schedule",
    // skills platform reads (skill_templates list/preview and skill_proposals propose/list are
    // open actions of the gated tools above)
    "skill_catalog",
    "list_secrets", // one masked name listing across the three scopes; there is no reveal path anywhere
    "list_my_ssh_keys", "show_channel_ssh", // the requester's own keys; this channel's SSH state and the connection block
    "add_my_ssh_key", "remove_my_ssh_key", // personal keys are self-service
    // operator decision 2026-09-05: a member's OWN skill tier (what only their runs carry) is
    // self-service like starring in a skill library — reversible, affects nobody else, no card
    // (skill_grants at scope personal, gated above only for the organization scope).
    // personal skill catalog tokens are self-service: the owner mints, lists and revokes their own,
    // and the token reaches only what its owner reaches (skills/token-scope.js)
    "create_my_skill_token", "list_my_skill_tokens", "revoke_my_skill_token",
    // operator decision 2026-09-27: personal and CHANNEL skills are their author's / the channel
    // members' and never wait for anyone. The handlers enforce the tier (a non-admin's organization
    // request becomes a channel skill plus an admin proposal; a full catalog delete is an admin's)
    // and tell the model to announce every change in its reply. Those are the open actions of
    // `skill` (create, update, delete) and `skill_templates` (apply), gated above per action.
    // sends ONE already-readable channel file to Composio's storage for a tool call the user asked
    // for; publishes nothing, spends only the identity the caller named, and the destination tool
    // call is separately visible. Path is confined to the channel folder.
    "stage_file_for_composio",
    "list_public_file_links", // read-only; shows ids and expiries, never reprints a minted URL
    // strictly de-escalating: it REMOVES public access. Gating a revocation would stall the one
    // action someone takes when a link should not have gone out.
    "revoke_public_file_link",
        // runs this channel's ALREADY-linked Drive sync early — the same pass the schedule runs anyway,
    // this channel only, obeying the admin's global switch; linking/unlinking stays gated
    "sync_channel_drive",
    // email accounts (gateway/email-accounts.js): the tools only USE a mailbox a person connected
    // on a settings surface, for the scopes this turn may see — the conversation's and the
    // VERIFIED author's own. Reading, filing and sending are the account owner's ordinary mail
    // actions (confirm-before-send is the guide's rule, like a Composio send); connecting,
    // changing or removing an account has no tool at all, so there is nothing here to gate.
    "list_email_accounts", "email_mailboxes", "email_search", "email_read",
    "email_download_attachment", "email_move", "email_set_flag", "email_send",
  ]);
  await withGateway({}, async (client) => {
    const { tools } = await client.listTools();
    assert.ok(tools.length > 20, `expected the full tool inventory, got ${tools.length}`);
    for (const tool of tools) {
      const gated = GATED.has(tool.name);
      const open = OPEN.has(tool.name);
      assert.ok(gated || open, `unclassified gateway tool "${tool.name}" — decide: CONTROL_PLANE gate or explicitly open, then add it to the matching list here`);
      assert.ok(!(gated && open), `"${tool.name}" is in both lists`);
    }
  });
});

const creationFiles = slug => [{ path: "SKILL.md", content: `---\nname: ${slug}\ndescription: Harmless skill authoring fixture.\n---\n\nReturn the fixture name.\n` }];
const announce = /Mention this skill change in your reply/;

test("both engines: an admin's skill writes land at once with no approval card, channel by default", async () => {
  const { getSkill } = await import("../src/gateway/skills/catalog.js");
  const { getUser } = await import("../src/config/store.js");
  const { channelSkillGrants } = await import("../src/gateway/skills/templates.js");
  for (const engine of ["claude", "codex"]) {
    approvalRequests.length = 0;
    approvalResponse = { allow: false, reason: "no card may be posted" };
    await withGateway({ engine }, async client => {
      const call = async (name, args) => resultText(await client.callTool({ name, arguments: args }));
      const channelSkill = `admin-channel-${engine}`;
      let out = await call("skill", { action: "create", slug: channelSkill, files: creationFiles(channelSkill) });
      assert.match(out, /Created channel skill/);
      assert.match(out, announce);
      assert.equal(getSkill(channelSkill).channelScope, CHANNEL, "no scope named = this channel's own skill");
      assert.equal(getSkill(channelSkill).visibility, "org");

      const orgSkill = `admin-org-${engine}`;
      out = await call("skill", { action: "create", slug: orgSkill, files: creationFiles(orgSkill), scope: "organization" });
      assert.match(out, /Created organization skill/);
      assert.equal(getSkill(orgSkill).channelScope, "", "an admin's organization skill goes straight into the shared library");
      assert.ok((await getChannelMeta(SLUG)).skills.includes(orgSkill));

      const personalSkill = `admin-personal-${engine}`;
      out = await call("skill", { action: "create", slug: personalSkill, files: creationFiles(personalSkill), personal: true });
      assert.match(out, /Created personal skill/);
      assert.ok((await getUser("U_CTRL_ADMIN")).skills.includes(personalSkill));

      const invalid = `invalid-personal-channel-${engine}`;
      out = await call("skill", { action: "create", slug: invalid, files: creationFiles(invalid), personal: true, scope: "channel" });
      assert.match(out, /personal skill cannot be scoped to a channel/);
      assert.equal(getSkill(invalid), null);

      for (const skill of [channelSkill, orgSkill]) {
        out = await call("skill", { action: "update", skill, files: [{ path: "references/marker.md", content: "edit" }] });
        assert.match(out, /now revision 2/);
        assert.match(out, announce);
      }
      out = await call("skill_grants", { action: "remove", scope: "channel", slugs: [channelSkill] });
      assert.match(out, /Deactivated here: `/);
      assert.ok(!channelSkillGrants(await getChannelMeta(SLUG)).includes(channelSkill), "a channel skill deactivates in this conversation");
      assert.equal(getSkill(channelSkill).deleted, false, "deactivating is not deleting");
      out = await call("skill_grants", { action: "add", scope: "channel", slugs: [channelSkill] });
      assert.match(out, /turned back on/);
      assert.ok(channelSkillGrants(await getChannelMeta(SLUG)).includes(channelSkill));
      assert.deepEqual((await getChannelMeta(SLUG)).skillsOff, [], "turning a section skill back on clears its deactivation");

      out = await call("skill", { action: "delete", skill: orgSkill });
      assert.match(out, /Removed `/);
      assert.equal(getSkill(orgSkill).deleted, true);
    });
    assert.equal(approvalRequests.length, 0, `${engine}: no skill write by an admin posted an approval card`);
  }
});

test("both engines: a member owns channel and personal skills without approval; the organization tier goes to an admin", async () => {
  const { getSkill, getProposal } = await import("../src/gateway/skills/catalog.js");
  const { channelSkillGrants } = await import("../src/gateway/skills/templates.js");
  for (const engine of ["claude", "codex"]) {
    const adminChannelSkill = `shared-channel-${engine}`;
    const adminOrgSkill = `shared-org-${engine}`;
    await withGateway({ engine }, async client => {
      await client.callTool({ name: "skill", arguments: { action: "create", slug: adminChannelSkill, files: creationFiles(adminChannelSkill) } });
      await client.callTool({ name: "skill", arguments: { action: "create", slug: adminOrgSkill, files: creationFiles(adminOrgSkill), scope: "organization" } });
    });
    approvalRequests.length = 0;
    approvalResponse = { allow: false, reason: "no card may be posted" };
    let deleteRequest = 0;
    await withGateway({ engine, author: "U_CTRL_MEMBER" }, async client => {
      const call = async (name, args) => resultText(await client.callTool({ name, arguments: args }));
      const own = `member-channel-${engine}`;
      let out = await call("skill", { action: "create", slug: own, files: creationFiles(own) });
      assert.match(out, /Created channel skill/);
      assert.equal(getSkill(own).createdBy, "U_CTRL_MEMBER");

      out = await call("skill", { action: "update", skill: adminChannelSkill, files: [{ path: "references/member.md", content: "member edit" }] });
      assert.match(out, /now revision 2/, "any member edits the channel's skills, whoever wrote them");

      const wantedOrg = `member-org-${engine}`;
      out = await call("skill", { action: "create", slug: wantedOrg, files: creationFiles(wantedOrg), scope: "organization" });
      assert.match(out, /Created channel skill/);
      assert.match(out, /promotion request #(\d+) is filed/);
      assert.equal(getSkill(wantedOrg).channelScope, CHANNEL, "a member's organization request starts as a channel skill");
      const promote = getProposal(Number(out.match(/promotion request #(\d+)/)[1]));
      assert.equal(promote.kind, "promote");
      assert.equal(promote.status, "pending");

      const orgRevision = getSkill(adminOrgSkill).currentRevisionId;
      out = await call("skill", { action: "update", skill: adminOrgSkill, files: [{ path: "references/member.md", content: "member edit" }] });
      assert.match(out, /change proposal #\d+ is filed/);
      assert.equal(getSkill(adminOrgSkill).currentRevisionId, orgRevision);
      assert.doesNotMatch(out, /now revision/, "an organization skill does not change on a member's word");

      out = await call("skill", { action: "delete", skill: adminChannelSkill });
      assert.match(out, /Deactivated `/);
      assert.match(out, /delete request #(\d+) is filed/);
      deleteRequest = Number(out.match(/delete request #(\d+)/)[1]);
      assert.equal(getSkill(adminChannelSkill).deleted, false, "only an admin deletes from the whole catalog");
      assert.ok(!channelSkillGrants(await getChannelMeta(SLUG)).includes(adminChannelSkill));

      out = await call("skill", { action: "set_scope", skill: own, scope: "library" });
      assert.match(out, /Only admins/);
    });
    assert.equal(approvalRequests.length, 0, `${engine}: nothing a member did with channel/personal skills posted a card`);

    // Approving a proposal is the one skill step that still carries a card: durable, applied on
    // the admin's click, never inline.
    approvalResponse = { allow: false, pending: true, approvalId: `decide-${engine}` };
    await withGateway({ engine }, async client => {
      const out = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: deleteRequest, decision: "approve" } }));
      assert.match(out, awaitingCard);
      assert.doesNotMatch(out, approvalReceipt);
    });
    assert.deepEqual(approvalRequests.map(r => [r.body.toolName, r.body.requiredTier]), [["skill_proposals", "admin"]]);
    assert.equal(getSkill(adminChannelSkill).deleted, false, "nothing changes until the click");
    const applied = await applySaved(approvalRequests[0].body, "U_CTRL_ADMIN");
    assert.equal(applied.ok, true, applied.error);
    assert.match(applied.message, /removed from the catalog/);
    assert.equal(getSkill(adminChannelSkill).deleted, true);
  }
});

test("both engines: a channel's members decide edits proposed for its own skills, with no card; nothing else", async () => {
  const { getSkill, getProposal, putSkillRevision, setSkillChannelScope } = await import("../src/gateway/skills/catalog.js");
  const { proposeSkillChange, currentFilesOf } = await import("../src/gateway/skills/authoring.js");
  const fileOf = (slug, path) => (currentFilesOf(getSkill(slug)) || []).find((f) => f.path === path)?.content?.toString();
  for (const engine of ["claude", "codex"]) {
    const own = `owned-here-${engine}`;
    const foreign = `owned-elsewhere-${engine}`;
    const org = `owned-org-${engine}`;
    await withGateway({ engine }, async client => {
      await client.callTool({ name: "skill", arguments: { action: "create", slug: own, files: creationFiles(own) } });
      await client.callTool({ name: "skill", arguments: { action: "create", slug: org, files: creationFiles(org), scope: "organization" } });
    });
    putSkillRevision({ slug: foreign, ownerKind: "local", files: creationFiles(foreign) });
    setSkillChannelScope(foreign, "C_MCP_OTHER");
    const file = (content) => [{ path: "references/fix.md", content }];
    const ownChange = proposeSkillChange({ skill: own, files: file("own fix"), note: "own fix", proposedBy: "U_OUTSIDER", channelSlug: "elsewhere" }).proposal.id;
    const ownFeedback = proposeSkillChange({ skill: own, kind: "feedback", note: "nice", proposedBy: "U_OUTSIDER", channelSlug: "elsewhere" }).proposal.id;
    const foreignChange = proposeSkillChange({ skill: foreign, files: file("foreign fix"), note: "foreign fix", proposedBy: "U_OUTSIDER", channelSlug: SLUG }).proposal.id;
    const orgChange = proposeSkillChange({ skill: org, files: file("org fix"), note: "org fix", proposedBy: "U_OUTSIDER", channelSlug: SLUG }).proposal.id;
    const ownPromote = proposeSkillChange({ skill: own, kind: "promote", note: "share it", proposedBy: "U_OUTSIDER", channelSlug: SLUG }).proposal.id;
    approvalRequests.length = 0;
    approvalResponse = { allow: false, reason: "no card may be posted" };
    await withGateway({ engine, author: "U_CTRL_MEMBER" }, async client => {
      const call = async (name, args) => resultText(await client.callTool({ name, arguments: args }));
      const listed = await call("skill_proposals", { action: "list" });
      for (const id of [ownChange, ownFeedback]) assert.match(listed, new RegExp(`#${id} `), "the owning channel sees edits of its skills");
      for (const id of [foreignChange, orgChange, ownPromote]) assert.doesNotMatch(listed, new RegExp(`#${id} `), "but not proposals it does not decide");

      let out = await call("skill_proposals", { action: "decide", id: ownChange, decision: "approve" });
      assert.match(out, new RegExp(`Proposal #${ownChange} approved — \`${own}\` is now revision 2`));
      assert.doesNotMatch(out, /pinned/, "a member's approval lands like their own edit, never as a pinned override");
      assert.equal(fileOf(own, "references/fix.md"), "own fix");
      assert.equal(getSkill(own).pinnedRevisionId, null);
      assert.equal(getProposal(ownChange).decidedBy, "U_CTRL_MEMBER");
      assert.match(await call("skill_proposals", { action: "decide", id: ownFeedback, decision: "reject" }), /rejected/);

      out = await call("skill_proposals", { action: "decide", id: foreignChange, decision: "approve" });
      assert.match(out, /skill of another channel; its members \(or an admin\) decide it there/);
      assert.equal(getProposal(foreignChange).status, "pending");
      out = await call("skill_proposals", { action: "decide", id: orgChange, decision: "approve" });
      assert.match(out, /Only admins/);
      assert.equal(getProposal(orgChange).status, "pending");
      out = await call("skill_proposals", { action: "decide", id: ownPromote, decision: "approve" });
      assert.match(out, /Only admins/, "sharing a channel skill with the organization stays with admins");
      assert.equal(getProposal(ownPromote).status, "pending");

      out = await call("skill", { action: "update", skill: foreign, files: file("direct") });
      assert.match(out, /belongs to another channel/);
      assert.match(out, /skill_proposals action `decide`/);
      out = await call("skill_proposals", { action: "propose", skill: foreign, files: file("asked"), note: "please" });
      assert.match(out, /A member of the channel that owns it \(or an admin\) reviews it there/);
      assert.doesNotMatch(out, /An admin reviews it/);
    });
    assert.equal(approvalRequests.length, 0, `${engine}: a member's decisions and refusals posted no card`);

    // An admin still decides everything; the organization edit keeps its card.
    approvalResponse = { allow: false, pending: true, approvalId: `org-edit-${engine}` };
    await withGateway({ engine }, async client => {
      const parked = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: orgChange, decision: "approve" } }));
      assert.match(parked, awaitingCard);
      const foreignOut = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: foreignChange, decision: "reject" } }));
      assert.match(foreignOut, /rejected/);
      await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: ownPromote, decision: "reject" } });
    });
    assert.deepEqual(approvalRequests.map(r => [r.body.toolName, r.body.requiredTier]), [["skill_proposals", "admin"]]);
  }
});

test("both engines: a member asks for a template change; only an admin edits a template, with its card", async () => {
  const { getTemplate, upsertTemplate } = await import("../src/gateway/skills/catalog.js");
  for (const engine of ["claude", "codex"]) {
    const tpl = `ctrl-tpl-${engine}`;
    upsertTemplate({ slug: tpl, name: `Ctrl Tpl ${engine}`, skills: [] });
    const wanted = `tpl-wanted-${engine}`;
    await withGateway({ engine }, async client => {
      await client.callTool({ name: "skill", arguments: { action: "create", slug: wanted, files: creationFiles(wanted), scope: "organization" } });
    });
    approvalRequests.length = 0;
    let requestId = 0;
    await withGateway({ engine, author: "U_CTRL_MEMBER" }, async client => {
      const refused = resultText(await client.callTool({ name: "skill_templates", arguments: { action: "update", template: tpl, add: [wanted] } }));
      assert.match(refused, /Only admins/);
      const asked = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "propose", skill: wanted, kind: "template", template: tpl, note: "our team needs it" } }));
      assert.match(asked, new RegExp(`template → template ${tpl}`));
      requestId = Number(asked.match(/Proposal #(\d+)/)[1]);
    });
    assert.equal(approvalRequests.length, 0, "a member's refusal and request post no card");
    assert.deepEqual(getTemplate(tpl).skills, []);

    // Approving the proposal and ADDING to a template push content into every following
    // conversation: both keep a durable admin card. Rejecting and removing are automatic.
    approvalResponse = { allow: false, pending: true, approvalId: `tpl-${engine}` };
    await withGateway({ engine }, async client => {
      const parked = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: requestId, decision: "approve" } }));
      assert.match(parked, awaitingCard);
      assert.deepEqual(getTemplate(tpl).skills, []);
      const applied = await applySaved(approvalRequests[0].body, "U_CTRL_ADMIN");
      assert.equal(applied.ok, true, applied.error);
      assert.match(applied.message, /added to the .* template/);
      assert.deepEqual(getTemplate(tpl).skills, [wanted]);
      const edited = resultText(await client.callTool({ name: "skill_templates", arguments: { action: "update", template: tpl, remove: [wanted] } }));
      assert.match(edited, /template updated/);
      assert.doesNotMatch(edited, approvalReceipt);
      assert.deepEqual(getTemplate(tpl).skills, []);
      const parkedAdd = resultText(await client.callTool({ name: "skill_templates", arguments: { action: "update", template: tpl, add: [wanted] } }));
      assert.match(parkedAdd, awaitingCard);
      assert.deepEqual(getTemplate(tpl).skills, [], "adding waits for the click");
      const rejectedProposal = resultText(await client.callTool({ name: "skill_proposals", arguments: { action: "decide", id: requestId, decision: "reject" } }));
      assert.doesNotMatch(rejectedProposal, awaitingCard);
    });
    assert.deepEqual(approvalRequests.map(r => [r.body.toolName, r.body.requiredTier]), [["skill_proposals", "admin"], ["skill_templates", "admin"]]);
    assert.match(approvalRequests[1].body.toolInput.details, /Add to the .* skill template/);
  }
});

test("a durable instruction approval never reports a live handler as approved even if IPC returns allow", async () => {
  approvalResponse = { allow: true };
  const file = path.join(DEFAULT_WORKDIR, "CLAUDE.md");
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  await withGateway({}, async client => {
    const result = await client.callTool({ name: "update_channel_instructions", arguments: { text: "- Must stay unapplied." } });
    assert.match(resultText(result), /Couldn't save the approval for `update_channel_instructions`/);
    assert.doesNotMatch(resultText(result), approvalReceipt);
  });
  assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, before);
});

test("the approved-result wrapper preserves mixed content, structured data, metadata and error status", async () => {
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createGatewayMcpServer, ctxFromClaims } = await import("../src/mcp/gateway-server.js");
  const ctx = ctxFromClaims({ channelId: CHANNEL, slug: SLUG, authorId: "U_CTRL_ADMIN", threadKey: "receipt-contract", principalTrusted: true }, {
    toolset: "memory-review", daemon: { available: () => true, call: async () => ({ allow: true }) },
  });
  const server = createGatewayMcpServer(ctx);
  const original = Object.freeze({
    isError: true,
    content: Object.freeze([
      Object.freeze({ type: "text", text: "The approved operation failed; no change was made.", annotations: { audience: ["user"] } }),
      Object.freeze({ type: "image", data: "aGVsbG8=", mimeType: "image/png" }),
    ]),
    structuredContent: Object.freeze({ changed: false, diagnostic: "fixture failure" }),
    _meta: Object.freeze({ trace: "receipt-test" }),
  });
  // The public-link card is the one gated call still answered inline (the model needs the URL).
  const { z } = await import("zod");
  const { audience } = await import("../src/mcp/tool-audience.ts");
  server.registerTool("create_public_file_link", audience("everyone", { inputSchema: { path: z.string(), purpose: z.string(), minutes: z.number() } }), async () => original);
  const client = new Client({ name: "receipt-contract", version: "1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "create_public_file_link", arguments: { path: "report.pdf", purpose: "share", minutes: 30 } });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content.slice(0, 2), original.content);
    assert.deepEqual(result.structuredContent, original.structuredContent);
    assert.deepEqual(result._meta, original._meta);
    assert.equal(result.content.length, 3);
    assert.match(result.content[2].text, approvalReceipt);
    assert.match(result.content[2].text, /does not establish whether the requested change succeeded/);
    assert.equal(original.content.length, 2, "the handler result is not mutated");
  } finally {
    await client.close();
    await server.close();
  }
});

test("list_channel_mcps names the conversation's custom MCP servers, never their URL or token", async () => {
  const original = await getChannelMeta(SLUG);
  try {
    await saveChannelMeta(SLUG, { ...original, customMcps: [{ name: "linear", url: "https://mcp.example.com/mcp?key=url-secret", token: "list-token-secret" }] });
    await withGateway({}, async (client) => {
      const listed = resultText(await client.callTool({ name: "list_channel_mcps", arguments: {} }));
      assert.match(listed, /Custom MCP servers here .*custom-linear/);
      assert.doesNotMatch(listed, /url-secret|list-token-secret|mcp\.example\.com/);
    });
  } finally {
    await saveChannelMeta(SLUG, original);
  }
});


test("both engines request durable worker approval for SSH egress, including Auto mode", async () => {
  const { patchChannelMeta } = await import("../src/config/store.js");
  const original = await getChannelMeta(SLUG);
  try {
    for (const engine of ["claude", "codex"]) {
      await patchChannelMeta(SLUG, { allowBash: true, allowNetwork: true, autoMode: true, egressRawHosts: ["existing.example"] });
      approvalRequests.length = 0;
      approvalResponse = { allow: false, pending: true, approvalId: `egress-${engine}` };
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async (client) => {
        const result = await client.callTool({ name: "allow_channel_ssh_host", arguments: { host: "8.8.8.8" } });
        assert.match(resultText(result), awaitingCard);
      });
      assert.equal(approvalRequests.length, 1);
      const request = approvalRequests[0].body;
      assert.equal(request.approvalType, "agent");
      assert.equal(request.requiredTier, "worker");
      assert.deepEqual(request.durableAction.args, { host: "8.8.8.8" });
      assert.match(request.toolInput.details, /22.*5432.*6543/);
      assert.deepEqual((await getChannelMeta(SLUG)).egressRawHosts, ["existing.example"]);
      const bad = await applySaved(request, "U_UNAUTHORIZED");
      assert.equal(bad.ok, false);
      const saved = await applySaved(request, "U_CTRL_MEMBER");
      assert.equal(saved.ok, true, saved.error);
      assert.deepEqual((await getChannelMeta(SLUG)).egressRawHosts, ["existing.example", "8.8.8.8"]);
      approvalRequests.length = 0;
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async (client) => {
        assert.match(resultText(await client.callTool({ name: "allow_channel_ssh_host", arguments: { host: "8.8.8.8" } })), /allowed/);
      });
      assert.equal(approvalRequests.length, 0, "an existing host needs no further approval");
      await patchChannelMeta(SLUG, { allowBash: false, adminMode: false, autoMode: false });
      const stale = await applySaved(request, "admin UI");
      assert.equal(stale.ok, false, "even admin UI cannot apply a worker approval in a read-only channel");
    }
  } finally { await saveChannelMeta(SLUG, original); }
});

test("both engines request ADMIN-clicked approval for a pinned private destination", async () => {
  const { patchChannelMeta } = await import("../src/config/store.js");
  const original = await getChannelMeta(SLUG);
  try {
    for (const engine of ["claude", "codex"]) {
      await patchChannelMeta(SLUG, { allowBash: true, allowNetwork: true, autoMode: true, egressPrivateHosts: [] });
      approvalRequests.length = 0;
      approvalResponse = { allow: false, pending: true, approvalId: `private-${engine}` };
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async (client) => {
        const result = await client.callTool({ name: "allow_channel_private_host", arguments: { host: "192.168.50.7", port: 22 } });
        assert.match(resultText(result), awaitingCard);
        const metadata = await client.callTool({ name: "allow_channel_private_host", arguments: { host: "169.254.169.254", port: 80 } });
        assert.match(resultText(metadata), /Couldn't request private egress: .*may never reach/);
      });
      assert.equal(approvalRequests.length, 1, "a refused destination posts no card");
      const request = approvalRequests[0].body;
      assert.equal(request.requiredTier, "admin");
      assert.deepEqual(request.durableAction.args, { host: "192.168.50.7", port: 22, address: "192.168.50.7" });
      assert.match(request.toolInput.details, /192\.168\.50\.7:22, pinned to 192\.168\.50\.7.*Only an organization admin/);
      assert.deepEqual((await getChannelMeta(SLUG)).egressPrivateHosts, []);
      assert.equal((await applySaved(request, "U_CTRL_MEMBER")).ok, false, "a member cannot approve a private destination");
      const saved = await applySaved(request, "U_CTRL_ADMIN");
      assert.equal(saved.ok, true, saved.error);
      assert.deepEqual((await getChannelMeta(SLUG)).egressPrivateHosts, ["192.168.50.7:22@192.168.50.7"]);
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async (client) => {
        assert.match(resultText(await client.callTool({ name: "revoke_channel_private_host", arguments: { host: "192.168.50.7" } })), /Removed/);
      });
      assert.deepEqual((await getChannelMeta(SLUG)).egressPrivateHosts, []);
    }
  } finally { await saveChannelMeta(SLUG, original); }
});

test("both engines propose one mandatory durable fork card carrying exact prompts", async () => {
  const { saveSession } = await import("../src/gateway/sessions.js");
  const author = "U_CTRL_FORKS";
  await setUser(author, { approved: true });
  await upsertChannelEntry(CHANNEL, { name: SLUG, type: "channel", isDM: false });
  await saveChannelMeta(SLUG, { channelId: CHANNEL, access: "approved", autoMode: true, workDir: tempDir("mcp-forks-") });
  const forks = [{ title: "One", prompt: "Discuss one" }, { title: "Two", prompt: "Discuss two" }];
  for (const engine of ["claude", "codex"]) {
    await saveSession(SLUG, "1.000", `source-${engine}`, engine, null, JSON.stringify({ backend: "container", scope: "project" }));
    approvalRequests.length = 0;
    approvalResponse = { pending: true, approvalId: `fork-${engine}` };
    await withGateway({ author, engine }, async client => {
      const result = await client.callTool({ name: "propose_thread_forks", arguments: { forks } });
      assert.match(resultText(result), awaitingCard);
    });
    assert.equal(approvalRequests.length, 1);
    const body = approvalRequests[0].body;
    assert.equal(body.approvalType, "agent");
    assert.equal(body.requiredTier, "owner");
    assert.equal(body.approveText, "Create 2 forks");
    assert.equal(body.denyText, "Cancel");
    assert.deepEqual(body.durableAction.forks, forks);
    assert.equal(body.durableAction.kind, "thread_forks");
    assert.equal(body.durableAction.sourceSessionId, `source-${engine}`);
  }
});


test("both engines bind custom SSH ports to durable human approval even when the hostname is already allowed", async () => {
  const { patchChannelMeta } = await import("../src/config/store.js");
  const original = await getChannelMeta(SLUG);
  try {
    for (const engine of ["claude", "codex"]) {
      await patchChannelMeta(SLUG, { allowBash: true, allowNetwork: true, autoMode: true, egressRawHosts: ["8.8.8.8"] });
      approvalRequests.length = 0;
      approvalResponse = { allow: false, pending: true, approvalId: `egress-port-${engine}` };
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async client => {
        assert.match(resultText(await client.callTool({ name: "allow_channel_ssh_host", arguments: { host: "8.8.8.8", port: 32921 } })), awaitingCard);
      });
      assert.equal(approvalRequests.length, 1);
      const request = approvalRequests[0].body;
      assert.deepEqual(request.durableAction.args, { host: "8.8.8.8", port: 32921 });
      assert.match(request.toolInput.details, /TCP port 32921 only/);
      assert.equal(request.requiredTier, "worker");
      assert.deepEqual((await getChannelMeta(SLUG)).egressRawHosts, ["8.8.8.8"]);
      const saved = await applySaved(request, "U_CTRL_MEMBER");
      assert.equal(saved.ok, true, saved.error);
      assert.deepEqual((await getChannelMeta(SLUG)).egressRawHosts, ["8.8.8.8", "8.8.8.8:32921"]);
      approvalRequests.length = 0;
      await withGateway({ engine, author: "U_CTRL_MEMBER" }, async client => {
        assert.match(resultText(await client.callTool({ name: "allow_channel_ssh_host", arguments: { host: "8.8.8.8", port: 32921 } })), /allowed/);
      });
      assert.equal(approvalRequests.length, 0);
    }
  } finally { await saveChannelMeta(SLUG, original); }
});
