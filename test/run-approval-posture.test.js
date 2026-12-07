// A run narrowed below its channel keeps that narrowing at the permission prompt.
//
// Regression (QA CAP-API-CONTROLS-01-ORD, Claude): a run API request with `mode: "read"` on a
// Worker+Auto channel still wrote a file. The read-mode Claude settings leave Write unlisted, so
// Claude asked through mcp__gateway__permission_prompt, and the daemon's approval path answered
// from the STORED channel (Auto on) without ever seeing the run's narrowed mode. The run's
// resolved Auto/Admin posture now rides the daemon-signed capability, the gateway MCP server
// copies the VERIFIED claim onto the approval request, and requestApproval narrows by it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ensureTestEnv } from "./helpers.js";
import { orchestratorSource } from "./run-source.ts";

ensureTestEnv();

const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { requestApproval } = await import("../src/gateway/approvals.ts");
const { setApprovalClient } = await import("../src/slack/approvals.js");
const { mintGatewayCapability, verifyGatewayCapability } = await import("../src/gateway/mcp-capability.js");
const { ctxFromClaims, createDirectDaemonIpc } = await import("../src/mcp/gateway-server.js");
const { buildEngineMcpRuntime } = await import("../src/gateway/run-engine-mcp.js");
const { applyRunOverrides } = await import("../src/gateway/run.js");
const { approvalPostureFor, postureAutoApproves, postureAllowsRememberedApproval, validApprovalPosture } = await import("../src/gateway/approval-posture.ts");

const AUTO_SLUG = "approval-posture-auto";
const AUTO_CHANNEL = "C_POSTURE_AUTO";
const ADMIN_SLUG = "approval-posture-admin";
const ADMIN_CHANNEL = "C_POSTURE_ADMIN";
const WORKER_SLUG = "approval-posture-worker";
const WORKER_CHANNEL = "C_POSTURE_WORKER";
const MEMBER = "U_POSTURE_MEMBER";
const ADMIN = "U_POSTURE_ADMIN";

await setUser(MEMBER, { name: "Posture Member", approved: true, isAdmin: false });
await setUser(ADMIN, { name: "Posture Admin", approved: true, isAdmin: true });
await upsertChannelEntry(AUTO_CHANNEL, { name: AUTO_SLUG, type: "channel", isDM: false });
await saveChannelMeta(AUTO_SLUG, { ...(await getChannelMeta(AUTO_SLUG)), access: "approved", allowBash: true, autoMode: true, adminMode: false, approvedTools: [] });
await upsertChannelEntry(ADMIN_CHANNEL, { name: ADMIN_SLUG, type: "channel", isDM: false });
await saveChannelMeta(ADMIN_SLUG, { ...(await getChannelMeta(ADMIN_SLUG)), access: "approved", adminMode: true, autoMode: false, approvedTools: [] });
await upsertChannelEntry(WORKER_CHANNEL, { name: WORKER_SLUG, type: "channel", isDM: false });
await saveChannelMeta(WORKER_SLUG, { ...(await getChannelMeta(WORKER_SLUG)), access: "approved", allowBash: true, autoMode: false, adminMode: false, approvedTools: [] });

function fakeClient() {
  const posted = [];
  return {
    posted,
    chat: {
      postMessage: async (payload) => {
        posted.push(payload);
        return { ts: `181${posted.length}.000100` };
      },
      postEphemeral: async () => {},
      update: async () => {},
    },
  };
}

// The prompt either resolves at once (auto-approved, no card) or parks on a posted card. A parked
// prompt is left pending (it would time out); the card is the evidence it was NOT auto-approved.
async function prompt(request) {
  const client = fakeClient();
  setApprovalClient(client);
  let settled = null;
  requestApproval(null, { toolName: "Write", toolInput: { file_path: "x.txt", content: "ok" }, ...request }).then((decision) => { settled = decision; });
  for (let i = 0; i < 20 && !settled && !client.posted.length; i++) await new Promise((r) => setImmediate(r));
  return { settled, cards: client.posted.length };
}

const READ = approvalPostureFor(applyRunOverrides({ allowBash: true, autoMode: true, adminMode: false }, { mode: "read" }));

test("a run API read override resolves to a posture with Auto and Admin off", () => {
  assert.deepEqual(READ, { autoMode: false, adminMode: false, allowBash: false });
  assert.deepEqual(approvalPostureFor(applyRunOverrides({ allowBash: true, autoMode: true }, { mode: "worker" })), { autoMode: false, adminMode: false, allowBash: true });
  assert.deepEqual(approvalPostureFor(applyRunOverrides({ allowBash: true, autoMode: true }, {})), { autoMode: true, adminMode: false, allowBash: true });
});

test("run API read on an Auto channel: the Write permission prompt is NOT auto-approved", async () => {
  const result = await prompt({ channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: "api", threadKey: "1800.000100", runPosture: READ });
  assert.equal(result.settled, null, "the prompt must not resolve without a human");
  assert.equal(result.cards, 1, "an approval card is posted instead of the stored Auto answering yes");
});

test("an ordinary Auto turn is still auto-approved (with its signed posture and without one)", async () => {
  const signed = await prompt({ channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: MEMBER, threadKey: "1800.000200", runPosture: { autoMode: true, adminMode: false } });
  assert.equal(signed.settled?.allow, true);
  assert.equal(signed.cards, 0);
  const legacy = await prompt({ channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: MEMBER, threadKey: "1800.000300" });
  assert.equal(legacy.settled?.allow, true, "a token minted before the claim existed keeps today's behavior");
  assert.equal(legacy.cards, 0);
});

test("admin path: an Admin channel still auto-approves its admin author, but not a run narrowed out of Admin", async () => {
  const admin = await prompt({ channelId: ADMIN_CHANNEL, slug: ADMIN_SLUG, authorId: ADMIN, threadKey: "1800.000400", runPosture: { autoMode: true, adminMode: true } });
  assert.equal(admin.settled?.allow, true);
  assert.equal(admin.cards, 0);
  const apiAdmin = await prompt({ channelId: ADMIN_CHANNEL, slug: ADMIN_SLUG, authorId: "api", threadKey: "1800.000500" });
  assert.equal(apiAdmin.settled?.allow, true, "the admin API principal without a posture claim is unchanged");
  const apiRead = await prompt({ channelId: ADMIN_CHANNEL, slug: ADMIN_SLUG, authorId: "api", threadKey: "1800.000600", runPosture: READ });
  assert.equal(apiRead.settled, null);
  assert.equal(apiRead.cards, 1, "mode read on an Admin channel removes the admin auto-approval too");
});

test("run API mode auto on an Admin channel is still auto-approved (the decision narrows, not each flag)", async () => {
  const posture = approvalPostureFor(applyRunOverrides({ adminMode: true, autoMode: false }, { mode: "auto" }));
  assert.deepEqual(posture, { autoMode: true, adminMode: false, allowBash: true });
  const result = await prompt({ channelId: ADMIN_CHANNEL, slug: ADMIN_SLUG, authorId: "api", threadKey: "1800.000650", runPosture: posture });
  assert.equal(result.settled?.allow, true, "channel (Admin + admin author) and run (Auto) both auto-approve");
  assert.equal(result.cards, 0);
  // A member's Auto-posture run in that Admin channel is not auto-approved: the CHANNEL half fails.
  const member = await prompt({ channelId: ADMIN_CHANNEL, slug: ADMIN_SLUG, authorId: MEMBER, threadKey: "1800.000660", runPosture: posture });
  assert.equal(member.settled, null);
  assert.equal(member.cards, 1);
});

test("a posture never widens the stored channel", async () => {
  const widened = await prompt({ channelId: WORKER_CHANNEL, slug: WORKER_SLUG, authorId: MEMBER, threadKey: "1800.000700", runPosture: { autoMode: true, adminMode: true } });
  assert.equal(widened.settled, null);
  assert.equal(widened.cards, 1, "a Worker channel asks even when a posture claims Auto/Admin");
  assert.equal(await postureAutoApproves({ autoMode: "yes" }, () => true), false, "a malformed posture fails closed");
  assert.equal(await postureAutoApproves(undefined, () => false), true, "no claim leaves the stored channel to decide");
  assert.equal(await postureAutoApproves({ autoMode: false, adminMode: true }, () => false), false, "Admin posture needs an admin author");
  const malformed = await prompt({ channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: MEMBER, threadKey: "1800.000750", runPosture: { autoMode: "true", adminMode: false } });
  assert.equal(malformed.settled, null);
  assert.equal(malformed.cards, 1, "a malformed posture on an Auto channel asks");
});

test("the posture is a signed, shape-checked capability claim", () => {
  const identity = { secret: "posture-secret", channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: "api", threadKey: "1.2", origin: "api_foreground", engine: "claude", principalTrusted: false };
  const token = mintGatewayCapability({ ...identity, approvalPosture: READ });
  const verified = verifyGatewayCapability(token, { secret: identity.secret });
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.claims.approvalPosture, READ);
  const legacy = verifyGatewayCapability(mintGatewayCapability(identity), { secret: identity.secret });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.claims.approvalPosture, undefined, "older tokens carry no posture and still verify");
  assert.throws(() => mintGatewayCapability({ ...identity, approvalPosture: { autoMode: "true", adminMode: false } }), /approval posture/);
  assert.equal(validApprovalPosture({ autoMode: true, adminMode: false, extra: true }), false);
  assert.equal(validApprovalPosture([true, false]), false);
  assert.equal(validApprovalPosture({ autoMode: false, adminMode: false, allowBash: "false" }), false);
  assert.equal(validApprovalPosture({ ...READ, extra: true }), false);
  const olderPosture = { autoMode: false, adminMode: false };
  assert.equal(verifyGatewayCapability(mintGatewayCapability({ ...identity, approvalPosture: olderPosture }), { secret: identity.secret }).ok, true);
});

test("the gateway MCP server forwards the VERIFIED posture and overwrites one a caller supplies", async () => {
  const seen = [];
  const daemon = createDirectDaemonIpc({ approval: async (body) => { seen.push(body); return { allow: false }; } });
  const base = { channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: MEMBER, threadKey: "1.3", origin: "api_foreground", engine: "claude", principalTrusted: true };
  const forged = { channelId: AUTO_CHANNEL, slug: AUTO_SLUG, threadKey: "1.3", toolName: "Write", runPosture: { autoMode: true, adminMode: true } };

  await ctxFromClaims({ ...base, approvalPosture: READ }, { daemon }).daemon.call("approval", forged);
  assert.deepEqual(seen.at(-1).runPosture, READ, "the signed claim wins over the body");
  await ctxFromClaims(base, { daemon }).daemon.call("approval", forged);
  assert.equal(Object.hasOwn(seen.at(-1), "runPosture"), false, "without a claim no posture reaches the daemon");

  // End to end through the real approval path: a read-mode claim on an Auto channel parks on a card.
  const client = fakeClient();
  setApprovalClient(client);
  const real = createDirectDaemonIpc({ approval: (body) => requestApproval(null, body) });
  let settled = null;
  ctxFromClaims({ ...base, authorId: "api", principalTrusted: false, threadKey: "1800.000800", approvalPosture: READ }, { daemon: real }).daemon
    .call("approval", { channelId: AUTO_CHANNEL, slug: AUTO_SLUG, authorId: "api", threadKey: "1800.000800", toolName: "Write", toolInput: { file_path: "y.txt" }, runPosture: { autoMode: true, adminMode: true } })
    .then((decision) => { settled = decision; });
  for (let i = 0; i < 20 && !settled && !client.posted.length; i++) await new Promise((r) => setImmediate(r));
  assert.equal(settled, null);
  assert.equal(client.posted.length, 1);
});

test("the warm-pool fingerprint changes with the posture, and the minted token carries it", async () => {
  const input = { channelId: "C_POSTURE_WARM", slug: "posture-warm", authorId: "U_POSTURE_WARM", threadKey: "9.9", origin: "slack_foreground", principalTrusted: true, engine: "claude", fingerprintNow: 10_000 };
  const auto = await buildEngineMcpRuntime({ ...input, approvalPosture: { autoMode: true, adminMode: false } });
  const read = await buildEngineMcpRuntime({ ...input, approvalPosture: READ });
  assert.notEqual(auto.mcpConfigFingerprint, read.mcpConfigFingerprint, "a warm Auto process must not serve a read-mode run");
  const worker = await buildEngineMcpRuntime({ ...input, approvalPosture: { autoMode: false, adminMode: false, allowBash: true } });
  assert.notEqual(worker.mcpConfigFingerprint, read.mcpConfigFingerprint, "Worker and Read must differ even with Auto/Admin both off");
  const verified = verifyGatewayCapability(read.gatewayCapability, { secret: process.env.CG_APPROVAL_SECRET });
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.claims.approvalPosture, READ);
});

test("run.js signs the RESOLVED posture into both the primary and the fallback MCP mint", () => {
  // The turn's own mint is the turn shell's (run-attempts/turn-shell.ts `mintOwnMcp`, called by the
  // orchestrator); a takeover mints its own (run-attempts/takeover.ts).
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").split("\n").filter((line) => line.includes("buildEngineMcpRuntime") && line.includes("({ ...mcpRuntimeInput"));
  const mints = [...read("src/gateway/run.js"), ...read("src/gateway/run-attempts/turn-shell.ts"), ...read("src/gateway/run-attempts/takeover.ts")];
  assert.equal(mints.length, 2, "the primary mint and the cross-harness fallback mint");
  assert.equal(read("src/gateway/run-attempts/turn-shell.ts").length, 1);
  assert.equal(read("src/gateway/run-attempts/takeover.ts").length, 1, "a takeover mints once, in mintTakeoverMcp");
  for (const call of mints) assert.match(call, /approvalPosture: approvalPostureFor\(meta\)/);
  // A takeover mints after its plan passed and its license can authenticate, and before the last
  // checks that write its config file: the steps of `takeOver`, in that order.
  const takeover = readFileSync(new URL("../src/gateway/run-attempts/takeover.ts", import.meta.url), "utf8");
  const body = takeover.slice(takeover.indexOf("async function takeOver("), takeover.indexOf("async function takeoverPlan("));
  const steps = ["await takeoverPlan(", "assertRuntimeCredentials(", "await mintTakeoverMcp(", "await launchTakeover(", "await runTakeoverAttempt(", "settleTakeover("].map((step) => body.indexOf(step));
  assert.ok(steps.every((at) => at > 0), "every step of a takeover is called from takeOver");
  assert.deepEqual([...steps].sort((a, b) => a - b), steps, "plan, credential check, mint, launch, attempt, settle");
  const mintStep = takeover.slice(takeover.indexOf("async function mintTakeoverMcp("), takeover.indexOf("async function launchTakeover("));
  assert.equal(read("src/gateway/run-attempts/takeover.ts")[0], mintStep.split("\n").find((line) => line.includes("buildEngineMcpRuntime")));
  // Minted lazily, after the admin unattended tier set autoMode on the run's meta. That line is in
  // the posture stage, so the position is read in the turn's execution order.
  const turn = orchestratorSource();
  const tier = turn.indexOf("if (adminUnattended) meta = { ...meta, autoMode: true };");
  const mint = turn.indexOf("await mintOwnMcp();");
  assert.ok(tier > 0, "the admin unattended tier still sets autoMode on the run's meta");
  assert.ok(mint > 0, "the gateway MCP capability is still minted lazily");
  assert.ok(tier < mint);
});

test("remembered grants compare effective capabilities and fail closed for malformed postures", async () => {
  const adminChannel = { adminMode: true, autoMode: false, allowBash: true };
  const autoRun = { adminMode: false, autoMode: true, allowBash: true };
  assert.equal(await postureAllowsRememberedApproval(autoRun, adminChannel, () => true), true, "Admin to Auto retains automatic and write capabilities");
  assert.equal(await postureAllowsRememberedApproval(READ, adminChannel, () => true), false);
  assert.equal(await postureAllowsRememberedApproval({ autoMode: false, adminMode: false, allowBash: true }, adminChannel, () => false), true, "ordinary non-admin Worker fallback keeps remembered grants");
  assert.equal(await postureAllowsRememberedApproval({ ...READ, allowBash: "true" }, {}, () => false), false);
  assert.equal(await postureAllowsRememberedApproval(undefined, adminChannel, () => true), true, "a token without the claim retains compatibility");
  assert.equal(await postureAllowsRememberedApproval({ autoMode: false, adminMode: false }, { allowBash: true }, () => false), true, "older two-flag Worker postures retain compatibility");
});
