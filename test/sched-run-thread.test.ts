// A scheduled run's tables, charts, snippets and shared files land in the run's own thread on
// every chat system (src/mcp/tools/chat-replies.ts postThreadKey, src/gateway/scheduler.js):
//   - the scheduler signs the run's delivery thread (the "Running" post, the day's thread or the
//     configured thread) into the run's capability as `questionThreadKey`, on Slack, Microsoft
//     Teams and Google Chat alike, and the tools post there instead of at the top level;
//   - a run delivered straight to the conversation (no thread) keeps its synthetic session key,
//     which each chat system's connector posts top-level;
//   - a key that is not a thread of the run's OWN conversation is refused at mint and ignored by
//     the tools (top-level), and no tool argument chooses the thread;
//   - the continuation of a scheduled run's question form (the chat system's foreground origin or
//     a recovery, signed with the form's thread) and a background agent the scheduled run launched
//     (`sched-…::agent-<id>`, signed with the run's admission thread) post in that thread too;
//   - a person's thread turn and a loop tick keep their own thread, and a background agent
//     (`<thread>::agent-<id>`) posts in its launching thread, the suffix dropped on every chat system.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { registerRichReplies, postThreadKey } = await load("../src/mcp/tools/chat-replies.ts");
const { register: registerShareFile } = await load("../src/mcp/tools/teams-native.js");
const { validatePlatformAdapter } = await load("../src/platforms/contract.js");
const { platformFor } = await load("../src/platforms/registry.js");
const { registerTransport, unregisterTransport } = await load("../src/platforms/live.js");
const { mintGatewayCapability, verifyGatewayCapability } = await load("../src/gateway/mcp-capability.js");
const { ctxFromClaims } = await load("../src/mcp/gateway-server.js");
const { taskDeliveryThread, scheduleDayKey } = await load("../src/gateway/scheduler.js");

const FIRE = "sched-9f2c1a7b-1700000000.000100";
const SECRET = "sched-run-thread-test-secret";

// One fixture per chat system: a conversation, its delivery thread, a real thread a person's turn
// runs in, and keys the run's conversation does not own.
const SYSTEMS = [
  { platform: "slack", channelId: "C_SCHED_THREAD", thread: "1796630400.123456", turn: "1700000000.000200", foreign: ["not-a-ts", "spaces/AAA/threads/T1"], foreground: "slack_foreground" },
  { platform: "msteams", channelId: "teams:19:schedthread@thread.tacv2", thread: "1796630400123", turn: "1700000000200", foreign: ["1796630400.123456", "spaces/AAA/threads/T1"], foreground: "msteams_foreground" },
  { platform: "googlechat", channelId: "gchat:spaces/AAA", thread: "spaces/AAA/threads/RUN1", turn: "spaces/AAA/threads/TURN1", foreign: ["spaces/BBB/threads/RUN1", "1796630400.123456"], foreground: "googlechat_foreground" },
] as const;

const text = (value: string) => ({ content: [{ type: "text", text: value }] });

function richTools(system: (typeof SYSTEMS)[number], ctx: Record<string, unknown>, calls: any[]) {
  const real = platformFor(system.platform);
  // The chat system's own thread rule, on an adapter that declares every rich reply (today only
  // Slack's does), so the same tools are exercised for each chat system's thread keys.
  const adapter = Object.assign(Object.create(validatePlatformAdapter({
    id: "probe", label: real.label, idPrefix: "probe:", folderName: "probe", transport: "test", status: "scaffold",
    conversationKinds: ["channel"], capabilities: { nativeTables: true, nativeCharts: true, snippets: true },
    formatOutbound: () => ({ text: "", chunks: [] }), createConnector: () => null, health: async () => ({ ready: false }),
  })), { questionFormThread: real.questionFormThread });
  const connector = {
    ready: () => true,
    async postTable(args: any) { calls.push(["post_table", args.threadKey, args.conversationId]); return {}; },
    async postChart(args: any) { calls.push(["post_chart", args.threadKey, args.conversationId]); return {}; },
    async uploadSnippet(args: any) { calls.push(["upload_snippet", args.threadKey, args.conversationId]); return {}; },
  };
  const tools = new Map<string, (args: any) => Promise<any>>();
  registerRichReplies({ registerTool: (name: string, _definition: unknown, handler: any) => { tools.set(name, handler); } },
    { channelId: system.channelId, text, ...ctx }, { adapter, connector });
  return tools;
}

async function postEverything(system: (typeof SYSTEMS)[number], ctx: Record<string, unknown>) {
  const calls: any[] = [];
  const tools = richTools(system, ctx, calls);
  assert.deepEqual([...tools.keys()].sort(), ["post_chart", "post_table", "upload_snippet"]);
  await tools.get("post_table")!({ caption: "c", headers: ["a"], rows: [["1"]] });
  await tools.get("post_chart")!({ chart_type: "pie", title: "t", segments: [{ label: "a", value: 1 }] });
  await tools.get("upload_snippet")!({ content: "a\tb\n1\t2", title: "export" });
  // The share_file tool: the chat system's real adapter (upload or private file controls) and a
  // connected transport whose shareFile records where it was asked to post.
  registerTransport(system.platform, { getConnector: () => ({ ready: () => true,
    async shareFile(args: any) { calls.push(["share_file", args.threadKey, args.channelId]); return { name: "report.pdf", inThread: true }; } }) });
  try {
    const share = new Map<string, (args: any) => Promise<any>>();
    registerShareFile({ registerTool: (name: string, _definition: unknown, handler: any) => { share.set(name, handler); } },
      { channelId: system.channelId, slug: "sched-thread", createdBy: "U_SCHED", text, requireChannelAccess: async () => true, ...ctx });
    await share.get("share_file")!({ path: "report.pdf" });
  } finally { unregisterTransport(system.platform); }
  for (const [, , conversation] of calls) assert.equal(conversation, system.channelId, "always the run's own conversation");
  return calls.map(([tool, threadKey]) => [tool, threadKey]);
}

const everywhere = (threadKey: string) => ["post_table", "post_chart", "upload_snippet", "share_file"].map((tool) => [tool, threadKey]);

for (const system of SYSTEMS) {
  test(`${system.platform}: a scheduled run with a delivery thread posts its table, chart, snippet and file in that thread`, async () => {
    assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule", questionThreadKey: system.thread }), everywhere(system.thread));
  });

  test(`${system.platform}: the delivery thread survives the signed capability, and a foreign one is refused at mint`, () => {
    const identity = { secret: SECRET, channelId: system.channelId, slug: "sched-thread", authorId: "U_SCHED", threadKey: FIRE, origin: "schedule", engine: "claude" };
    const verified = verifyGatewayCapability(mintGatewayCapability({ ...identity, questionThreadKey: system.thread }), { secret: SECRET });
    assert.equal(verified.ok, true);
    assert.equal(postThreadKey(ctxFromClaims(verified.claims), platformFor(system.platform)), system.thread);
    for (const foreign of system.foreign) {
      assert.throws(() => mintGatewayCapability({ ...identity, questionThreadKey: foreign }), /question routing/, `${foreign} is not ${system.platform}'s`);
    }
  });

  test(`${system.platform}: a scheduled run without a thread, or with a key its conversation does not own, posts top-level`, async () => {
    assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule", questionThreadKey: "" }), everywhere(FIRE));
    assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule" }), everywhere(FIRE));
    for (const foreign of system.foreign) {
      assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule", questionThreadKey: foreign }), everywhere(FIRE), foreign);
    }
  });

  test(`${system.platform}: a person's thread turn, a background agent and a loop tick keep their own thread`, async () => {
    // A real thread of the session key wins: a turn never borrows the signed one, even when present.
    assert.deepEqual(await postEverything(system, { threadKey: system.turn, origin: system.foreground, questionThreadKey: system.thread }), everywhere(system.turn));
    // A background agent posts in its launching thread: the `::agent-<id>` suffix is dropped, so
    // Teams' and Google Chat's file controls reach the thread too.
    const agent = `${system.turn}::agent-7`;
    assert.deepEqual(await postEverything(system, { threadKey: agent, origin: "background_agent" }), everywhere(system.turn));
    assert.deepEqual(await postEverything(system, { threadKey: agent, origin: "background_agent", questionThreadKey: system.thread, admissionThreadKey: system.thread }), everywhere(system.turn));
    // A loop tick runs as a schedule on the thread's own key, which wins over the signed one.
    assert.deepEqual(await postEverything(system, { threadKey: system.turn, origin: "schedule", questionThreadKey: system.thread }), everywhere(system.turn));
  });

  test(`${system.platform}: a background agent launched by a scheduled run posts in the run's delivery thread`, async () => {
    const agent = `${FIRE}::agent-7`;
    assert.deepEqual(await postEverything(system, { threadKey: agent, origin: "background_agent", admissionThreadKey: system.thread }), everywhere(system.thread));
    // The claim survives the signed capability.
    const verified = verifyGatewayCapability(mintGatewayCapability({ secret: SECRET, channelId: system.channelId, slug: "sched-thread", authorId: "U_SCHED",
      threadKey: agent, admissionThreadKey: system.thread, origin: "background_agent", engine: "claude" }), { secret: SECRET });
    assert.equal(verified.ok, true);
    assert.equal(postThreadKey(ctxFromClaims(verified.claims), platformFor(system.platform)), system.thread);
    // A channel-level fire's admission key, no claim or a foreign one: top-level.
    for (const admissionThreadKey of [`schedule-fire-r1`, undefined, ...system.foreign]) {
      assert.deepEqual(await postEverything(system, { threadKey: agent, origin: "background_agent", admissionThreadKey }), everywhere(agent), String(admissionThreadKey));
    }
    // Only a background agent borrows the admission thread: a scheduled run's own key does not.
    assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule", admissionThreadKey: system.thread }), everywhere(FIRE));
  });

  test(`${system.platform}: the continuation of a scheduled run's question form posts in the form's thread`, async () => {
    // run.ts continues on the synthetic session key, signed with the form's thread, as the chat
    // system's foreground turn (or a recovery after a restart).
    for (const origin of [system.foreground, "recovery"]) {
      assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin, questionThreadKey: system.thread }), everywhere(system.thread), origin);
      assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin, questionThreadKey: "" }), everywhere(FIRE), origin);
      for (const foreign of system.foreign) {
        assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin, questionThreadKey: foreign }), everywhere(FIRE), foreign);
      }
    }
  });

  test(`${system.platform}: daily-thread delivery signs and posts into that day's thread`, async () => {
    const now = new Date("2026-12-07T09:00:00Z");
    const sched = { id: "s1", channelId: system.channelId, delivery: "daily-thread", dailyThreadDate: scheduleDayKey(now), dailyThreadTs: system.thread };
    const thread = await taskDeliveryThread(null, sched, "Daily report", now);
    assert.equal(thread, system.thread);
    assert.equal(platformFor(system.platform).questionFormThread(thread, system.channelId), true);
    assert.deepEqual(await postEverything(system, { threadKey: FIRE, origin: "schedule", questionThreadKey: thread }), everywhere(system.thread));
  });
}
