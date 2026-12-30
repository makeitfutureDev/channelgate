import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, symlink } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
process.env.CG_FS_ROOT = process.env.TMPDIR;
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { prepareInstructionApproval, executeInstructionApproval } = await import("../src/gateway/instruction-approvals.js");
const { requestApproval, lookupApproval, applyApprovalDecision, listPendingApprovals, setDurableApprovalExecutor } = await import("../src/gateway/approvals.ts");
const { handleApprovalClick } = await import("../src/slack/approvals.js");
const { approvalActionKey, getApprovalRequest, transitionApprovalRequest, recoverInterruptedApprovalExecutions } = await import("../src/gateway/approval-requests.js");
const repo = fileURLToPath(new URL("..", import.meta.url));
let serial = 0;

async function fixture() {
  const n = ++serial;
  const slug = `instruction-approval-${n}`;
  const channelId = `C_INSTRUCTION_${n}`;
  const authorId = `U_INSTRUCTION_${n}`;
  const adminId = `U_INSTRUCTION_ADMIN_${n}`;
  const workDir = tempDir("cg-instruction-approval-");
  const file = path.join(workDir, "CLAUDE.md");
  await writeFile(file, "Existing instructions.\n");
  await setUser(authorId, { approved: true, isAdmin: false });
  await setUser(adminId, { approved: true, isAdmin: true });
  await upsertChannelEntry(channelId, { name: slug, type: "channel", isDM: false });
  await saveChannelMeta(slug, { channelId, workDir, access: "approved" });
  const posted = [];
  const updates = [];
  const ephemeral = [];
  const client = { chat: {
    postMessage: async (payload) => { posted.push(payload); return { ts: `1900.${posted.length}` }; },
    update: async (payload) => updates.push(payload),
    postEphemeral: async (payload) => ephemeral.push(payload),
  } };
  return { slug, channelId, authorId, adminId, workDir, file, client, posted, updates, ephemeral,
    ctx: { slug, channelId, createdBy: authorId, threadKey: `1800.${n}` } };
}

async function ask(f, args = { text: "- Preserve this exact approved rule." }, ctx = f.ctx) {
  const action = await prepareInstructionApproval(ctx, args);
  const response = await requestApproval({ getClient: () => f.client }, {
    channelId: ctx.channelId, slug: ctx.slug, authorId: ctx.createdBy, threadKey: ctx.threadKey,
    toolName: "update_channel_instructions", approvalType: "agent",
    requiredTier: action.mode === "replace" ? "admin" : "",
    toolInput: { details: `${action.mode}:\n${action.text}` }, durableAction: action,
  });
  assert.equal(response.pending, true);
  assert.equal(response.allow, false);
  return response.approvalId;
}

async function decide(f, id, { decision = "approve", actorId = f.authorId, comment = "" } = {}) {
  setDurableApprovalExecutor(executeInstructionApproval);
  const { entry, durable } = lookupApproval(id);
  return applyApprovalDecision({ id, entry, durable, decision, actorId, comment, client: f.client });
}

test("an instruction approval outlives four minutes and writes once after concurrent decisions", async (t) => {
  const f = await fixture();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const id = await ask(f);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(getApprovalRequest(id).status, "pending");
  const listing = listPendingApprovals().find((row) => row.id === id);
  assert.equal(listing.expiresAt, null);
  assert.equal(listing.kind, "channel_instructions");
  assert.equal(Object.hasOwn(listing, "action"), false);
  setDurableApprovalExecutor(executeInstructionApproval);
  const captured = lookupApproval(id);
  const apply = () => applyApprovalDecision({ id, entry: captured.entry, durable: captured.durable, decision: "approve", actorId: f.authorId, client: f.client });
  const results = await Promise.all([apply(), apply()]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.find((result) => !result.ok).code, 409);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n\n- Preserve this exact approved rule.\n");
  assert.equal(getApprovalRequest(id).status, "consumed");
  assert.equal(lookupApproval(id).entry, null);
  assert.match(JSON.stringify(f.updates), /standing instructions/);
  assert.doesNotMatch(JSON.stringify(f.updates), /started.*background job|Check status/);
});

test("an approval created in a terminated process is actionable in a fresh process", async () => {
  const f = await fixture();
  const script = `
    const { prepareInstructionApproval, executeInstructionApproval } = await import('./src/gateway/instruction-approvals.js');
    const { requestApproval, lookupApproval, applyApprovalDecision, setDurableApprovalExecutor } = await import('./src/gateway/approvals.ts');
    await import('./src/slack/approvals.js'); // registers the Slack card renderer
    const input = JSON.parse(process.argv[1]);
    if (input.id) {
      setDurableApprovalExecutor(executeInstructionApproval);
      const found = lookupApproval(input.id);
      const result = await applyApprovalDecision({ id: input.id, entry: found.entry, durable: found.durable, decision: 'approve', actorId: input.ctx.createdBy });
      process.stdout.write(JSON.stringify(result));
    } else {
      const action = await prepareInstructionApproval(input.ctx, { text: '- Restart-persistent rule.' });
      const client = { chat: { postMessage: async () => ({ ts: '1901.001' }), postEphemeral: async () => {} } };
      const result = await requestApproval({ getClient: () => client }, { channelId: input.ctx.channelId, slug: input.ctx.slug, authorId: input.ctx.createdBy, threadKey: input.ctx.threadKey, toolName: 'update_channel_instructions', approvalType: 'agent', toolInput: { details: action.text }, durableAction: action });
      process.stdout.write(JSON.stringify(result));
    }
  `;
  const child = (input) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(input)], {
    cwd: repo, env: process.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }));
  const pending = child({ ctx: f.ctx });
  assert.equal(pending.pending, true);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
  assert.equal(child({ ctx: f.ctx, id: pending.approvalId }).ok, true);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n\n- Restart-persistent rule.\n");
  assert.equal(child({ ctx: f.ctx, id: pending.approvalId }).ok, false);
});

test("pending duplicates reuse one card and every exact authority field affects the key", async () => {
  const f = await fixture();
  const id = await ask(f);
  assert.equal(await ask(f), id);
  assert.equal(f.posted.length, 1);
  const action = getApprovalRequest(id).action;
  for (const field of ["channelId", "slug", "authorId", "threadKey", "text", "mode", "fingerprint", "workDir"]) {
    assert.notEqual(approvalActionKey({ ...action, [field]: `${action[field]}-different` }), approvalActionKey(action), field);
  }
  assert.equal(approvalActionKey({ ...action, label: "Different display label" }), approvalActionKey(action));
  assert.notEqual(await ask(f, { text: "- Another rule." }), id);
});

test("denial and change-request comments never change instructions", async () => {
  for (const options of [{ decision: "deny" }, { decision: "approve", comment: "Please revise the rule." }]) {
    const f = await fixture();
    const id = await ask(f);
    assert.equal((await decide(f, id, options)).ok, true);
    assert.equal(getApprovalRequest(id).status, "denied");
    assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
  }
});

// The live restart-dialog step in TEST-PLAN.md quotes this repaint: a member's own Comment decides
// the durable instruction card and the card names the tool and the request.
test("a member's comment repaints the durable instruction card as a change request", async () => {
  const f = await fixture();
  const id = await ask(f);
  assert.equal((await decide(f, id, { decision: "comment", comment: "Not now, please" })).ok, true);
  assert.equal(getApprovalRequest(id).status, "denied");
  const painted = JSON.stringify(f.updates.at(-1));
  assert.match(painted, /💬 update_channel_instructions/);
  assert.match(painted, new RegExp(`Changes requested by <@${f.authorId}>:\\\\nNot now, please`));
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
});

test("changing the file or destination while pending fails closed", async () => {
  for (const drift of ["contents", "workDir", "channelId"]) {
    const f = await fixture();
    const id = await ask(f);
    if (drift === "contents") await writeFile(f.file, "A newer instruction.\n");
    else await saveChannelMeta(f.slug, { ...(await getChannelMeta(f.slug)), [drift]: drift === "workDir" ? tempDir("cg-instruction-moved-") : "C_DIFFERENT" });
    const result = await decide(f, id);
    assert.equal(result.ok, false, drift);
    assert.equal(getApprovalRequest(id).status, "failed");
    assert.doesNotMatch(await readFile(f.file, "utf8"), /Preserve this exact/);
  }
});

test("two distinct approvals for one version cannot overwrite each other concurrently", async () => {
  const f = await fixture();
  const first = await ask(f, { text: "- First candidate." });
  const second = await ask(f, { text: "- Second candidate." });
  const results = await Promise.all([decide(f, first), decide(f, second)]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.match(results.find((result) => !result.ok).error, /instructions changed/);
  const contents = await readFile(f.file, "utf8");
  assert.match(contents, /^Existing instructions\./);
  assert.equal((contents.match(/candidate\./g) || []).length, 1);
});

test("a revoked requester cannot execute, including through authenticated admin UI", async () => {
  for (const actor of ["requester", "admin UI"]) {
    const f = await fixture();
    const id = await ask(f);
    await setUser(f.authorId, { approved: false, isAdmin: false });
    const result = await decide(f, id, { actorId: actor === "requester" ? f.authorId : actor });
    assert.equal(result.ok, false);
    assert.match(result.error, /no longer authorized/);
    assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
  }
});

test("replace requires an admin requester and an admin click, rechecked at execution", async () => {
  const f = await fixture();
  await assert.rejects(prepareInstructionApproval(f.ctx, { mode: "replace", text: "Replace everything." }), /Only admins/);
  const id = await ask(f, { mode: "replace", text: "Approved replacement." }, { ...f.ctx, createdBy: f.adminId });
  setDurableApprovalExecutor(executeInstructionApproval);
  await handleApprovalClick({ ack: async () => {}, body: { user: { id: f.authorId }, channel: { id: f.channelId }, message: { ts: "1900.1" } },
    action: { action_id: "cg_approve", value: id }, client: f.client });
  assert.equal(getApprovalRequest(id).status, "pending");
  assert.match(JSON.stringify(f.ephemeral), /admin/);
  await setUser(f.adminId, { approved: true, isAdmin: false });
  assert.equal((await decide(f, id, { actorId: "admin UI" })).ok, false);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");

  const allowed = await fixture();
  const replace = await ask(allowed, { mode: "replace", text: "Approved replacement." }, { ...allowed.ctx, createdBy: allowed.adminId });
  assert.equal((await decide(allowed, replace, { actorId: allowed.adminId })).ok, true);
  assert.equal(await readFile(allowed.file, "utf8"), "Approved replacement.\n");
});

test("reserved admin UI and requester-bound link decisions execute the exact saved mutation", async () => {
  for (const actorId of ["admin UI", "link"]) {
    const f = await fixture();
    const id = await ask(f);
    assert.equal((await decide(f, id, { actorId })).ok, true);
    assert.match(await readFile(f.file, "utf8"), /Preserve this exact approved rule/);
  }
  const f = await fixture();
  const id = await ask(f);
  assert.equal((await decide(f, id, { actorId: "U_UNKNOWN_APPROVER" })).ok, false);
});

test("restart during claimed execution records uncertainty and never replays the append", async () => {
  const f = await fixture();
  const id = await ask(f);
  transitionApprovalRequest(id, "pending", "executing", { decidedBy: f.authorId });
  const recovered = recoverInterruptedApprovalExecutions();
  assert.ok(recovered.failed >= 1);
  assert.equal(getApprovalRequest(id).status, "failed");
  assert.match(getApprovalRequest(id).error, /uncertain/);
  assert.equal(lookupApproval(id).entry, null);
  assert.equal(await readFile(f.file, "utf8"), "Existing instructions.\n");
});

test("unreviewable rule text and malformed saved actions are refused", async () => {
  const f = await fixture();
  for (const text of ["", "x".repeat(2401), "```hidden fence``` "]) {
    await assert.rejects(prepareInstructionApproval(f.ctx, { text }));
  }
  await assert.rejects(prepareInstructionApproval(f.ctx, { text: "A rule.", mode: "invalid" }));
  const action = await prepareInstructionApproval(f.ctx, { text: "x".repeat(2400) });
  const invalid = await executeInstructionApproval({ status: "pending", action });
  assert.equal(invalid.ok, false);
  assert.equal(f.posted.length, 0);
});

test("the approved canonical AGENTS sibling is preserved and a changed link target invalidates approval", async () => {
  const f = await fixture();
  const agents = path.join(f.workDir, "AGENTS.md");
  const { unlink } = await import("node:fs/promises");
  await unlink(f.file);
  await writeFile(agents, "Canonical instructions.\n");
  await symlink("AGENTS.md", f.file);
  const id = await ask(f);
  assert.equal((await decide(f, id)).ok, true);
  assert.match(await readFile(agents, "utf8"), /Preserve this exact/);
  const pending = await ask(f, { text: "- Another instruction." });
  await unlink(f.file);
  await writeFile(f.file, "Different target.\n");
  assert.equal((await decide(f, pending)).ok, false);
  assert.equal(await readFile(f.file, "utf8"), "Different target.\n");
});

// A default work folder's CLAUDE.md is [gateway-managed block] + [the channel's own section]. The
// gateway regenerates the block on its own (a mode/Auto/Clean/network switch, an update that
// rewords a hard rule, the admin's global instructions), so a durable card must be bound to the
// section a person reviewed — the channel's own — and not to the gateway's block (QA campaign
// qa073, SLACK-APPROVAL-CARD-04: a card posted before the 0.7.3 restart was refused after it).
async function defaultFolderFixture() {
  const f = await fixture();
  const { ensureChannelFolder } = await import("../src/gateway/folders.js");
  const { workspaceFolder } = await import("../src/config/paths.js");
  const meta = { ...(await getChannelMeta(f.slug)), name: f.slug };
  delete meta.workDir;
  await saveChannelMeta(f.slug, meta);
  const workDir = workspaceFolder(f.slug, undefined);
  await ensureChannelFolder(f.slug, meta);
  const file = path.join(workDir, "CLAUDE.md");
  const { splitGatewayBlock } = await import("../src/gateway/folders.js");
  assert.equal(splitGatewayBlock(await readFile(file, "utf8")).found, true, "the default folder carries the managed block");
  return { ...f, workDir, file, meta, ensureChannelFolder, splitGatewayBlock };
}

async function switchToWorker(f) {
  const before = await readFile(f.file, "utf8");
  const meta = { ...(await getChannelMeta(f.slug)), allowBash: true };
  await saveChannelMeta(f.slug, meta);
  await f.ensureChannelFolder(f.slug, meta);
  const after = await readFile(f.file, "utf8");
  assert.notEqual(after, before, "the mode switch rewrote the managed block");
  assert.equal(f.splitGatewayBlock(after).rest.trim(), f.splitGatewayBlock(before).rest.trim(), "the channel's own section is unchanged");
  assert.match(after, /Mode: \*\*worker\*\*/);
  return after;
}

test("a pending card on a default folder still applies after the gateway rewrites the managed block", async () => {
  const f = await defaultFolderFixture();
  const id = await ask(f, { text: "- Survives a mode switch." });
  const regenerated = await switchToWorker(f);
  const result = await decide(f, id);
  assert.equal(result.ok, true, result.error);
  assert.equal(getApprovalRequest(id).status, "consumed");
  const content = await readFile(f.file, "utf8");
  assert.match(content, /\n\n- Survives a mode switch\.\n$/, "the rule is appended to the channel's own section");
  const block = regenerated.slice(0, regenerated.indexOf("<!-- GATEWAY-INSTRUCTIONS:END -->"));
  assert.ok(content.startsWith(block), "the current (regenerated) managed block is kept verbatim");
  assert.match(content, /Mode: \*\*worker\*\*/);
});

test("a pending card on a default folder still refuses when the channel's own section changed", async () => {
  for (const alsoSwitch of [false, true]) {
    const f = await defaultFolderFixture();
    const id = await ask(f);
    const cur = await readFile(f.file, "utf8");
    await writeFile(f.file, `${cur.replace(/\s+$/, "")}\n\n- Someone else's newer rule.\n`);
    if (alsoSwitch) await switchToWorker(f);
    const result = await decide(f, id);
    assert.equal(result.ok, false, `alsoSwitch=${alsoSwitch}`);
    assert.match(result.error, /instructions changed while approval was pending/);
    assert.equal(getApprovalRequest(id).status, "failed");
    assert.doesNotMatch(await readFile(f.file, "utf8"), /Preserve this exact/);
  }
});

// Cards saved before this fix carry the whole-file fingerprint. An unchanged file proves the
// reviewed section is unchanged, so those still apply; once anything in the file moved, the old
// fingerprint cannot tell the gateway's block from the channel's section, so it fails closed.
test("a card saved with the legacy whole-file fingerprint applies only while the whole file is unchanged", async () => {
  const { createHash } = await import("node:crypto");
  const { updateChannelInstructions, channelInstructionsSnapshot } = await import("../src/gateway/folders.js");
  for (const drift of ["none", "block", "own"]) {
    const f = await defaultFolderFixture();
    const legacy = createHash("sha256").update(JSON.stringify([f.file, await readFile(f.file, "utf8")])).digest("hex");
    assert.notEqual((await channelInstructionsSnapshot(f.slug, f.meta)).fingerprint, legacy, "new cards carry the own-section fingerprint");
    if (drift === "block") await switchToWorker(f);
    if (drift === "own") await writeFile(f.file, `${(await readFile(f.file, "utf8")).replace(/\s+$/, "")}\n\n- Newer rule.\n`);
    const meta = await getChannelMeta(f.slug);
    const apply = updateChannelInstructions(f.slug, meta, { text: `- Legacy card ${drift}.`, expectedFingerprint: legacy });
    if (drift === "none") await apply;
    else await assert.rejects(apply, /instructions changed while approval was pending/, drift);
    assert.equal(/Legacy card/.test(await readFile(f.file, "utf8")), drift === "none", drift);
  }
});

test("project-block and custom-folder fingerprints keep their existing shape", async () => {
  const { createHash } = await import("node:crypto");
  const { channelInstructionsSnapshot, projectInstructionsBlock } = await import("../src/gateway/folders.js");
  const hash = (file, value) => createHash("sha256").update(JSON.stringify([file, value])).digest("hex");
  const f = await fixture();
  const meta = await getChannelMeta(f.slug);
  assert.equal((await channelInstructionsSnapshot(f.slug, meta)).fingerprint, hash(f.file, "Existing instructions.\n"), "custom folder: the whole file");
  // A custom folder that happens to contain the gateway markers is the project's own file: whole file.
  const marked = "<!-- GATEWAY-INSTRUCTIONS:START -->\nx\n<!-- GATEWAY-INSTRUCTIONS:END -->\n\nOwn.\n";
  await writeFile(f.file, marked);
  assert.equal((await channelInstructionsSnapshot(f.slug, meta)).fingerprint, hash(f.file, marked));
  await writeFile(f.file, `${projectInstructionsBlock("# Guide")}\n\n- Channel rule.\n`);
  assert.equal((await channelInstructionsSnapshot(f.slug, meta)).fingerprint, hash(f.file, "- Channel rule."), "project file: the channel's own section");
});
