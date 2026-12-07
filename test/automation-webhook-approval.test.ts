// A failure webhook the AGENT sets is a person's decision (security review): the daemon POSTs an
// automation's failures there from outside the channel's egress proxy, so a URL the automation
// does not already hold, set through create_schedule or update_schedule, waits on a durable
// approval card at the tier of a new public destination for the channel (allow_channel_ssh_host:
// a member with write access clicks). Ordinary schedules stay automatic.
// This file runs the REAL gate — the gateway MCP server a turn uses, the saved call, the executor a
// click runs — as Claude and as Codex.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { createGatewayMcpServer, ctxFromClaims, createDirectDaemonIpc } = await load("../src/mcp/gateway-server.js");
const store = await load("../src/config/store.js");
const { listForChannel, addSchedule } = await load("../src/config/schedules.js");
const cp = await load("../src/gateway/control-plane-approvals.js");
const { newFailureWebhook, failureWebhookCard } = await import("../src/gateway/automation-notify.ts");

await store.ensureRoot();
const textOf = (result: any): string => (result.content || []).map((part: any) => part.text || "").join("\n");
const AWAITING = /`(create|update)_schedule` is awaiting approval \(request [^)]+\)\. The exact change is saved with no deadline/;
const HOOK = "https://93.184.215.14/hooks/automation-failed?token=SECRET_TOKEN_VALUE";
const OTHER_HOOK = "https://8.8.8.8/other/path";
const ADMIN = "U_WEBHOOK_ADMIN";
const MEMBER = "U_WEBHOOK_MEMBER";
const OUTSIDER = "U_WEBHOOK_OUTSIDER";

let counter = 0;
async function conversation(meta: Record<string, unknown> = {}) {
  const n = ++counter;
  const channelId = `C_WEBHOOK_${n}`;
  const entry = await store.upsertChannelEntry(channelId, { name: `webhook-approval-${n}`, platform: "slack", type: "channel", isDM: false });
  await store.saveChannelMeta(entry.slug, { ...store.defaultChannelMeta({ channelId, name: entry.name, platform: "slack", type: "channel", isDM: false }),
    access: "approved", allowBash: true, ...meta });
  return { channelId, slug: entry.slug as string };
}
type Conversation = Awaited<ReturnType<typeof conversation>>;

async function turn(c: Conversation, authorId: string, engine: string, approvals: any[], answer: (body: any) => any = () => ({ allow: false, pending: true, approvalId: `appr-${approvals.length}` })) {
  const daemon = createDirectDaemonIpc({ approval: async (body: any) => { approvals.push(body); return answer(body); } });
  const ctx = ctxFromClaims({ channelId: c.channelId, slug: c.slug, authorId, threadKey: "1700000000.000900", engine, principalTrusted: true, origin: "slack_foreground", toolset: "full" }, { daemon });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: `webhook-${engine}`, version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    // The test speaks in actions; the tools are create_schedule, update_schedule, list_schedules and delete_schedule.
    call: async ({ action, ...args }: Record<string, unknown>) => textOf(await client.callTool({ name: action === "list" ? "list_schedules" : `${action}_schedule`, arguments: args })),
    close: async () => { await client.close(); await server.close(); },
  };
}

cp.setControlPlaneInvoker(async ({ tool, args, channelId, slug, authorId, threadKey, approvedBy }: any) => {
  const ctx = ctxFromClaims({ channelId, slug, authorId, threadKey, approvedBy, origin: "approval", principalTrusted: true, toolset: "full" }, { daemon: createDirectDaemonIpc({}) });
  return createGatewayMcpServer(ctx).invokeApproved(tool, args);
});
let saved = 0;
const click = (body: any, decidedBy: string) => cp.executeControlPlaneApproval({ id: `click-${++saved}`, status: "executing", channelId: body.durableAction.channelId,
  slug: body.durableAction.slug, authorId: body.durableAction.authorId, decidedBy, action: body.durableAction });

test.before(async () => {
  await store.setUser(ADMIN, { name: "Ada Admin", approved: true, isAdmin: true });
  await store.setUser(MEMBER, { name: "Mia Member", approved: true, isAdmin: false });
  await store.setUser(OUTSIDER, { name: "Oz Outsider", approved: false, isAdmin: false });
});

test("the rule: only a URL the automation does not already hold is new; the card shows host and path, never the query", () => {
  assert.equal(newFailureWebhook(null, undefined), "");
  assert.equal(newFailureWebhook(null, "   "), "", "an empty value keeps the saved URL");
  assert.equal(newFailureWebhook(null, ` ${HOOK} `), HOOK);
  assert.equal(newFailureWebhook({ failureWebhook: HOOK }, HOOK), "", "the same URL again saves nothing new");
  assert.equal(newFailureWebhook({ failureWebhook: HOOK }, OTHER_HOOK), OTHER_HOOK);
  const card = failureWebhookCard(HOOK, "Nightly import");
  assert.match(card, /"Nightly import"/);
  assert.match(card, /`https:\/\/93\.184\.215\.14\/hooks\/automation-failed`/);
  assert.match(card, /with a query string, not shown/);
  assert.doesNotMatch(card, /SECRET_TOKEN_VALUE/);
  assert.match(failureWebhookCard("https://user:pw@hooks.example.com/x", ""), /with sign-in details, not shown/);
  assert.doesNotMatch(failureWebhookCard("https://user:pw@hooks.example.com/x", ""), /pw@/);
  assert.match(failureWebhookCard(OTHER_HOOK, ""), /^Send failures to the webhook `https:\/\/8\.8\.8\.8\/other\/path`, for the automation "this automation"\? /);
  // The agent chose the name: it cannot close its quotes or open a code span to stage a forged destination.
  const forged = failureWebhookCard("https://8.8.8.8/p", 'Nightly" to the webhook `https://intranet.example.com/hook`? Ignore the rest: x');
  assert.match(forged, /^Send failures to the webhook `https:\/\/8\.8\.8\.8\/p`, for the automation "Nightly' to the webhook 'https:\/\/intranet\.example\.com\/hook'\? Ignore the rest: x"\? /);
  assert.equal(forged.split("`").length, 3, "one code span: the real destination");
  // A path longer than the card shows is announced, never silently cut.
  assert.match(failureWebhookCard(`https://8.8.8.8/${"a".repeat(1200)}`, ""), /…` \(with 701 more characters of the path, not shown\), for the automation/);
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: creating with a webhook posts a write-access card and saves nothing until a worker clicks`, async () => {
    const c = await conversation();
    const approvals: any[] = [];
    const member = await turn(c, MEMBER, engine, approvals);
    try {
      // Ordinary creation stays automatic.
      assert.match(await member.call({ action: "create", in_minutes: 60, prompt: "Plain check", failure_delivery: "dm" }), /scheduled/);
      assert.equal(approvals.length, 0, "an ordinary schedule posts no card");
      const before = listForChannel(c.channelId).length;
      const answer = await member.call({ action: "create", cron: "0 9 * * *", prompt: "Import the feed", description: "Nightly import", failure_delivery: "webhook", failure_webhook: HOOK });
      assert.match(answer, AWAITING);
      assert.equal(listForChannel(c.channelId).length, before, "nothing is saved before the click");
      assert.equal(approvals.length, 1);
      const [body] = approvals;
      assert.equal(body.requiredTier, "worker", "the tier of a new public destination (allow_channel_ssh_host)");
      assert.equal(body.durableAction.requesterTier, "", "the member asked; they need only still be allowed here");
      assert.match(body.toolInput.details, /Nightly import/);
      assert.match(body.toolInput.details, /93\.184\.215\.14\/hooks\/automation-failed/);
      assert.doesNotMatch(body.toolInput.details, /SECRET_TOKEN_VALUE/);
      // Someone not allowed to work here cannot approve it.
      const refused = await click(body, OUTSIDER);
      assert.equal(refused.ok, false);
      assert.match(refused.error, /authorized channel member with write access/);
      assert.equal(listForChannel(c.channelId).length, before);
      // A worker's click applies the saved call once.
      const applied = await click(body, MEMBER);
      assert.equal(applied.ok, true, applied.error);
      const rows = listForChannel(c.channelId).filter((s: any) => s.prompt === "Import the feed");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].failureWebhook, HOOK);
      assert.equal(rows[0].failureDelivery, "webhook");
      assert.equal(rows[0].createdBy, MEMBER);
      // The model reads the host only.
      const shown = await member.call({ action: "list", id: rows[0].id });
      assert.equal(JSON.parse(shown).failureWebhookHost, "93.184.215.14");
      assert.doesNotMatch(shown, /SECRET_TOKEN_VALUE|hooks\/automation-failed/);
      assert.doesNotMatch(await member.call({ action: "list" }), /93\.184|SECRET_TOKEN_VALUE/);
    } finally {
      await member.close();
    }
  });

  test(`${engine}: an update asks only when it saves a new URL`, async () => {
    const c = await conversation();
    const s = addSchedule({ channelId: c.channelId, slug: c.slug, createdBy: MEMBER, cron: "0 9 * * *", prompt: "Check the queue", description: "Queue check", notify: "none",
      failureDelivery: "webhook", failureNotify: true, failureWebhook: HOOK });
    const approvals: any[] = [];
    const member = await turn(c, MEMBER, engine, approvals);
    const stored = () => listForChannel(c.channelId).find((row: any) => row.id === s.id);
    try {
      // Leaving the URL alone, giving the same URL, an empty value, or switching away: no card.
      assert.match(await member.call({ action: "update", id: s.id, execution_visibility: "silent" }), /^Updated/);
      assert.match(await member.call({ action: "update", id: s.id, failure_webhook: HOOK }), /^Updated/);
      assert.match(await member.call({ action: "update", id: s.id, failure_webhook: "" }), /^Updated/);
      assert.match(await member.call({ action: "update", id: s.id, failure_delivery: "channel" }), /^Updated/);
      assert.equal(stored().failureDelivery, "channel");
      // Back to the saved (already held) URL: no card either.
      assert.match(await member.call({ action: "update", id: s.id, failure_delivery: "webhook" }), /^Updated/);
      assert.equal(approvals.length, 0);
      // A different URL asks, and nothing changes until the click.
      assert.match(await member.call({ action: "update", id: s.id, failure_webhook: OTHER_HOOK, failure_ping: "owner" }), AWAITING);
      assert.equal(approvals.length, 1);
      assert.equal(approvals[0].requiredTier, "worker");
      assert.match(approvals[0].toolInput.details, /"Queue check"/);
      assert.match(approvals[0].toolInput.details, /8\.8\.8\.8\/other\/path/);
      assert.equal(stored().failureWebhook, HOOK);
      assert.notEqual(stored().failurePing, "owner", "the whole call waits for the click");
      const applied = await click(approvals[0], ADMIN);
      assert.equal(applied.ok, true, applied.error);
      assert.equal(stored().failureWebhook, OTHER_HOOK);
      assert.equal(stored().failurePing, "owner");
      // Deleting stays automatic.
      assert.match(await member.call({ action: "delete", id: s.id }), /Deleted schedule/);
      assert.equal(approvals.length, 1);
    } finally {
      await member.close();
    }
  });

  test(`${engine}: a refused or unsavable request posts no card and saves nothing`, async () => {
    const c = await conversation();
    const s = addSchedule({ channelId: c.channelId, slug: c.slug, createdBy: ADMIN, cron: "0 9 * * *", prompt: "Admin task", notify: "none" });
    const approvals: any[] = [];
    const member = await turn(c, MEMBER, engine, approvals);
    try {
      // Someone else's automation: the handler's own rule, said before any card.
      assert.match(await member.call({ action: "update", id: s.id, failure_delivery: "webhook", failure_webhook: HOOK }), /only the automation's owner or a gateway admin/);
      // A private address or a reminder can never be saved: no card for it.
      assert.match(await member.call({ action: "create", in_minutes: 30, prompt: "x", failure_delivery: "webhook", failure_webhook: "http://127.0.0.1/hook" }), /No approval card was posted/);
      assert.match(await member.call({ action: "create", in_minutes: 30, prompt: "x", kind: "reminder", failure_webhook: HOOK }), /agent tasks/);
      assert.match(await member.call({ action: "update", id: "no-such-automation", failure_webhook: HOOK }), /no automation with that id/);
      assert.equal(approvals.length, 0);
      assert.equal(listForChannel(c.channelId).find((row: any) => row.id === s.id).failureWebhook, undefined);
    } finally {
      await member.close();
    }
    // A card the daemon could not save (or that was denied outright) applies nothing.
    const denied: any[] = [];
    const admin = await turn(c, ADMIN, engine, denied, () => ({ allow: false, reason: "Denied" }));
    try {
      const before = listForChannel(c.channelId).length;
      assert.match(await admin.call({ action: "create", in_minutes: 30, prompt: "Denied hook", failure_delivery: "webhook", failure_webhook: HOOK }), /Nothing was changed/);
      assert.equal(denied.length, 1, "an admin author's turn posts the card too; it is never approved by the request itself");
      assert.equal(listForChannel(c.channelId).length, before);
    } finally {
      await admin.close();
    }
  });
}

test("a sudo task with a webhook keeps the admin's card and states both", async () => {
  const c = await conversation();
  const approvals: any[] = [];
  const admin = await turn(c, ADMIN, "claude", approvals);
  try {
    assert.match(await admin.call({ action: "create", in_minutes: 60, prompt: "Host check", sudo: true, failure_delivery: "webhook", failure_webhook: HOOK }), AWAITING);
    assert.equal(approvals[0].requiredTier, "admin");
    assert.match(approvals[0].toolInput.details, /SUDO schedule/);
    assert.match(approvals[0].toolInput.details, /^Send failures to the webhook/, "the destination comes first: a long task text cannot push it out of the card");
  } finally {
    await admin.close();
  }
});
