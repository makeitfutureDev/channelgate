// Unattended delivery on Slack, characterized: the Slack Web API calls an agent-mail exchange, an
// HTTP run API turn and a recovered saved answer make, recorded BEFORE those three paths stopped
// importing Slack's own modules and went through the conversation surface
// (src/platforms/conversation-surface.ts). Moving them must leave every call as it is: the same
// method, in the same order, with the same arguments. `UPDATE_UNATTENDED_CALLS=1` rewrites
// test/fixtures/unattended-delivery-slack-calls.json for a deliberate behaviour change.
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const scratch = String(ensureTestEnv());
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
process.env.CG_WORKSPACE_DIR = path.join(scratch, "unattended-workspaces");
{
  const { writeFileSync: write, mkdirSync } = await import("node:fs");
  const { operatorClaudeConfigDir } = await import("../src/gateway/claude-login.js");
  const file = path.join(operatorClaudeConfigDir(), ".credentials.json");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  write(file, JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-unattended", expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 } }), { mode: 0o600 });
}

type Row = Record<string, any>;
const { upsertChannelEntry, saveChannelMeta, setUser } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { setRuntimeResolver } = await import("../src/gateway/run.js") as unknown as { setRuntimeResolver: (resolver: unknown) => void };
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { AgentMail, getAgentMessage } = await import("../src/gateway/agent-mail.js") as unknown as { AgentMail: new (options: Row) => Row; getAgentMessage: (id: string) => Row | null };
const { startApiRun, getApiJob } = await import("../src/gateway/api-runs.js");
const { slackAnswer, slackDeliveryIdentity, deliverTurnAnswer } = await import("../src/gateway/turn-answer.ts");
const { recoverConnectedTurnAnswers } = await import("../src/gateway/turn-answer-recovery.ts");
const { mintedCapabilityClaims } = await import("../src/gateway/mcp-capability.js");

// ── the recorded calls ───────────────────────────────────────────────────────
const callsFile = path.join(projectRoot, "test", "fixtures", "unattended-delivery-slack-calls.json");
const update = process.env.UPDATE_UNATTENDED_CALLS === "1";
const recorded: Row = existsSync(callsFile) ? JSON.parse(readFileSync(callsFile, "utf8")) : {};
function check(name: string, calls: unknown) {
  const seen = JSON.parse(JSON.stringify(calls));
  if (update) {
    recorded[name] = seen;
    writeFileSync(callsFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.ok(recorded[name], `no recorded calls for "${name}" (UPDATE_UNATTENDED_CALLS=1 records them)`);
  assert.deepEqual(seen, recorded[name]);
}

// Run-specific values (ids, clocks, costs, the scratch root) say nothing about which calls were made.
function plain(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replaceAll(scratch, "<root>")
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
      .replace(/\(job `[0-9a-f-]{12}`\)/g, "(job `<job>`)")
      .replace(/session=\S+/g, "session=<id>")
      .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m)\b/g, "<time>")
      .replace(/\$\d+(?:\.\d+)?/g, "$<cost>")
      .replace(/\b\d+(?:[.,]\d+)?\s?(?:k|K)?\s?tokens?\b/g, "<tokens>");
  }
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => typeof v !== "function" && v !== undefined).map(([k, v]) => [k, plain(v)]));
  }
  return value;
}

// A Slack WebClient that answers every call the paths make and records each one with its arguments.
function recordingSlack(user: string) {
  const calls: Row[] = [];
  let seq = 0;
  const record = (method: string, args: Row = {}) => { calls.push({ method, args: plain(args) }); };
  const ok = (method: string, extra: Row = {}) => async (args: Row = {}) => { record(method, args); return { ok: true, ...extra }; };
  const client: Row = {
    chat: {
      postMessage: async (args: Row) => { record("chat.postMessage", args); return { ok: true, ts: `1800000000.${String(++seq).padStart(6, "0")}`, channel: args.channel }; },
      update: ok("chat.update"),
      delete: ok("chat.delete"),
      postEphemeral: ok("chat.postEphemeral"),
      getPermalink: async (args: Row) => { record("chat.getPermalink", args); return { ok: true, permalink: `https://example.slack.com/archives/${args.channel}/p${String(args.message_ts).replace(".", "")}` }; },
    },
    reactions: { add: ok("reactions.add"), remove: ok("reactions.remove") },
    assistant: { threads: { setStatus: ok("assistant.threads.setStatus") } },
    users: {
      info: async ({ user: id }: Row) => ({ ok: true, user: { id, real_name: "Unattended User" } }),
      list: async () => ({ ok: true, members: [{ id: user, real_name: "Unattended User", profile: { display_name: "Unattended User" } }], response_metadata: {} }),
    },
    conversations: {
      info: async ({ channel }: Row) => ({ ok: true, channel: { id: channel } }),
      members: async () => ({ ok: true, members: [user], response_metadata: {} }),
      replies: async () => ({ ok: true, messages: [], response_metadata: {} }),
      history: async () => ({ ok: true, messages: [] }),
    },
    auth: { test: async () => ({ ok: true, user_id: "U_BOT", bot_id: "B_BOT", team_id: "T_UD" }) },
    apiCall: async (method: string, args: Row = {}) => { record(`apiCall:${method}`, args); return { ok: true }; },
    chatStream: (args: Row) => {
      record("chatStream", args);
      const stream: Row = {
        ts: `1800000000.${String(++seq).padStart(6, "0")}`,
        append: async (payload: Row) => { record("stream.append", payload); return { ok: true }; },
        stop: async (payload: Row = {}) => { record("stream.stop", payload); return { ok: true }; },
      };
      return stream;
    },
  };
  return { client, calls };
}

const settle = async (rounds = 600) => { for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
async function until(predicate: () => unknown, what: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test.afterEach(() => setRuntimeResolver(null));

test("agent mail between two Slack channels: opener, both turns' progress, the waiting status and the answers", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const REQUESTER = "U_UD_ASKER", SOURCE = "C_UD_SOURCE", TARGET = "C_UD_TARGET", ORIGIN_THREAD = "1700000000.000100";
  const entries = new Map<string, Row>([
    [SOURCE, { channelId: SOURCE, slug: "ud-source", name: "ud-source", type: "channel", isDM: false }],
    [TARGET, { channelId: TARGET, slug: "ud-target", name: "ud-target", type: "channel", isDM: false }],
  ]);
  const metas = new Map<string, Row>([...entries.values()].map((entry) => [entry.slug, { channelId: entry.channelId, type: "channel", isDM: false, access: "approved" }]));
  const { client, calls } = recordingSlack(REQUESTER);
  const runs: Row[] = [];
  const mail = new AgentMail({
    slack: { snapshot: () => ({ connected: true, teamId: "T_UD", botUserId: "U_BOT" }), getClient: () => client },
    loadChannels: async () => [...entries.values()],
    loadEntry: async (id: string) => entries.get(id) || null,
    loadMeta: async (slug: string) => metas.get(slug) || null,
    loadUser: async (id: string) => (id === REQUESTER ? { approved: true, name: "Alex", replyMentions: true } : null),
    checkMembership: async () => ({ inSource: true, inTarget: true, target: { type: "channel", archived: false } }),
    resolveClient: () => client,
    runner: async (args: Row) => {
      runs.push(args);
      const content = args.origin === "agent_message" ? "Pipeline: **12** open deals <!channel>." : "The sales agent says 12 open deals.";
      args.onEvent?.({ kind: "tool_use", name: "Read", id: `tool-${runs.length}`, input: {} });
      args.onDelta?.(content);
      return { content, engine: "claude", costUSD: 0.01, durationMs: 1200, usage: { input_tokens: 10, output_tokens: 5 } };
    },
    now: () => 1_800_000_000_000,
    turnMaxMs: 60_000,
  });
  const sent = await mail.send({ channelId: SOURCE, slug: "ud-source", createdBy: REQUESTER, threadKey: ORIGIN_THREAD, to: TARGET,
    message: "What is the **Q4** pipeline? <!here> `<!channel>` <@U_SOMEONE>", origin: "slack_foreground" });
  await until(() => getAgentMessage(sent.id)?.status === "delivered", "the exchange to finish");
  await settle();
  assert.equal(runs.length, 2);
  check("agent-mail/slack-exchange", calls);
});

test("an HTTP run API turn in a Slack channel: kickoff, permalink, live progress and the answer", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const CHANNEL = "C_UD_API";
  const entry = await upsertChannelEntry(CHANNEL, { name: "ud-api", type: "channel" });
  const meta = { channelId: CHANNEL, name: "ud-api", type: "channel", template: "custom", engine: "claude", allowedMcps: [], platform: "slack" };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug: string, m: Row) => fakeTarget(backend, slug, m));
  const { client, calls } = recordingSlack("U_UD_API");
  const slack = { snapshot: () => ({ connected: true, teamId: "T_UD", botUserId: "U_BOT" }), getClient: () => client };
  const started = await startApiRun({ message: "Summarize **today** <!channel> `<!here>`", channel: CHANNEL, slack, queueMemoryReview: () => null });
  assert.equal(started.ok, true, started.error || "");
  await until(() => { const job = getApiJob(started.jobId); return job && !["running", "queued"].includes(job.status) && !job.deliveryPending; }, "the run to settle");
  await settle();
  assert.equal(getApiJob(started.jobId).status, "completed");
  // Slack's progress card draws the live progress plan, so the run keeps `report_progress` (the
  // stub engine copies its --mcp-config aside, named after the run folder).
  const cwd = resolveRuntime(entry.slug, meta).cwd;
  const gateway = JSON.parse(readFileSync(path.join(process.env.TMPDIR || "/tmp", `cg-stub-mcp-${path.basename(cwd)}.json`), "utf8")).mcpServers.gateway.env;
  assert.equal(gateway.CG_PROGRESS_REPORT, "1");
  assert.equal(mintedCapabilityClaims(gateway.CG_GATEWAY_CAPABILITY).progressReport, true);
  check("api-run/slack-thread", calls);
});

// A channel token's run acts AS its creator, a real Slack user: its reply streams to them
// (chat.startStream), tags them when they asked for reply mentions, and its menu is theirs. These
// are the options whose loss re-opens the streamed-reply stall, so they are recorded too.
test("an HTTP run API turn from a channel token in a Slack channel: the streamed reply, the mention and the creator's menu", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const CHANNEL = "C_UD_API_TOKEN", CREATOR = "U_UD_TOKEN";
  const entry = await upsertChannelEntry(CHANNEL, { name: "ud-api-token", type: "channel" });
  const meta = { channelId: CHANNEL, name: "ud-api-token", type: "channel", template: "custom", engine: "claude", allowedMcps: [], platform: "slack" };
  await saveChannelMeta(entry.slug, meta);
  await mkdir(resolveRuntime(entry.slug, meta).cwd, { recursive: true });
  await setUser(CREATOR, { approved: true, name: "Token Creator", replyMentions: true });
  const backend = createFakeRuntimeBackend();
  setRuntimeResolver((slug: string, m: Row) => fakeTarget(backend, slug, m));
  const { client, calls } = recordingSlack(CREATOR);
  const slack = { snapshot: () => ({ connected: true, teamId: "T_UD", botUserId: "U_BOT" }), getClient: () => client };
  const principal = { channelId: CHANNEL, slug: entry.slug, createdBy: CREATOR, tokenId: "tok_ud" };
  const started = await startApiRun({ message: "Summarize **today** <!channel>", principal, slack, queueMemoryReview: () => null });
  assert.equal(started.ok, true, started.error || "");
  await until(() => { const job = getApiJob(started.jobId); return job && !["running", "queued"].includes(job.status) && !job.deliveryPending; }, "the run to settle");
  await settle();
  assert.equal(getApiJob(started.jobId).status, "completed");
  assert.ok(calls.some((call) => call.method === "chatStream"), "the creator's reply is streamed");
  check("api-run/slack-channel-token", calls);
});

test("a saved Slack answer recovered after a restart: the chunked reply with its footer and buttons", async () => {
  const CHANNEL = "C_UD_RECOVER", AUTHOR = "U_UD_RECOVER", THREAD = "1700000000.000200";
  const entry = await upsertChannelEntry(CHANNEL, { name: "ud-recover", type: "channel" });
  await saveChannelMeta(entry.slug, { channelId: CHANNEL, name: "ud-recover", type: "channel", template: "custom", engine: "claude", platform: "slack" });
  await setUser(AUTHOR, { approved: true, name: "Recover User" });
  const { client, calls } = recordingSlack(AUTHOR);
  const slack = { snapshot: () => ({ connected: true, teamId: "T_UD", botUserId: "U_BOT" }), getClient: () => client };
  const long = Array.from({ length: 120 }, (_, i) => `- line **${i}** of the recovered report with a [link](https://example.com/${i})`).join("\n");
  const saved = slackAnswer({ channelId: CHANNEL, threadKey: THREAD, sessionKey: THREAD, authorId: AUTHOR, slug: entry.slug, isDM: false,
    identity: slackDeliveryIdentity("T_UD", "U_BOT"), text: `# Report\n\n${long}\n\n\`<!channel>\` done`, footer: "claude · 1.2s · $0.01" });
  await deliverTurnAnswer(saved, "ud-recovered", async () => "defer", async () => assert.fail("deferred"));
  await recoverConnectedTurnAnswers(slack);
  const preview = slackAnswer({ ...saved, preview: true, text: "short answer" });
  await deliverTurnAnswer(preview, "ud-recovered-preview", async () => "defer", async () => assert.fail("deferred"));
  await recoverConnectedTurnAnswers(slack);
  check("recovery/slack-answer", calls);
});
