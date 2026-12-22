import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { getDb } = await import("../src/db/index.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { createApiToken } = await import("../src/gateway/api-tokens.js");
const { createGatewayMcpServer, ctxFromClaims } = await import("../src/mcp/gateway-server.js");

async function channel(channelId, name, dmUserId = "") {
  const shape = { channelId, name, type: dmUserId ? "im" : "channel", isDM: Boolean(dmUserId) };
  const entry = await upsertChannelEntry(channelId, shape);
  await saveChannelMeta(entry.slug, { ...shape, access: "approved", dmUserId });
  return { channelId, slug: entry.slug };
}

const here = await channel("CLOOKUP", "inspect-runs");
const other = await channel("gchat:spaces/RUN", "remote-runs");
const dm = await channel("DPRIVATE", "job-dm", "UOWNER");
await setUser("UADMIN", { approved: true, isAdmin: true });
await setUser("UOWNER", { approved: true });
await setUser("UMEMBER", { approved: true });
const token = createApiToken({ ...here, createdBy: "UOWNER", name: "test" }).record;

function save(id, where, patch = {}) {
  const job = {
    ...where, id, status: "completed", createdMs: Date.now(), completedMs: Date.now(), taskStatus: "blocked",
    message: "request-only Bearer private_value", result: { content: "answer-only" }, outcome: { summary: "blocked-only" },
    principalKind: "api", author: "UMEMBER", webhook: "forbidden-endpoint", textForRun: "forbidden-prompt",
    sessionId: "forbidden-session", resumeCommand: "forbidden-command", cwd: "forbidden-path",
    ...patch,
  };
  getDb().prepare("INSERT INTO api_jobs(id, status, created_ms, data) VALUES (?,?,?,?)").run(id, job.status, job.createdMs, JSON.stringify(job));
  return id;
}
const remote = save("00000001-123", other, { visibility: "hidden", threadKey: "api:fake" });
const local = save("00000002-123", here, { principalKind: "user", apiTokenId: token.id, author: "UOWNER" });
const org = save("00000003-123", here);
const direct = save("00000004-123", dm);
const restricted = await channel("CRESTRICT", "restricted-runs");
await saveChannelMeta(restricted.slug, { ...restricted, access: "none", allowedUsers: ["UOWNER"] });
const excluded = save("00000007-123", restricted);
const running = save("00000005-123", other, { slackThread: true, threadKey: "spaces/RUN/threads/one",
  status: "running", taskStatus: null, completedMs: null, result: null, outcome: null });

async function useTool(claims, run) {
  const ctx = ctxFromClaims({ ...here, threadKey: "1.000", authorId: "UADMIN", engine: "claude",
    origin: "slack_foreground", principalTrusted: true, ...claims });
  const server = createGatewayMcpServer(ctx);
  const client = new Client({ name: "run-status", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    await run(async (job_id, detail, extra) => {
      const out = await client.callTool({ name: "get_run_status", arguments: { job_id, detail, ...extra } });
      const text = out.content[0].text;
      assert.doesNotMatch(text, /forbidden-|private_value/);
      return out.isError ? { error: text } : JSON.parse(text);
    }, client);
  } finally {
    await client.close();
    await server.close();
  }
}

for (const engine of ["claude", "codex"]) {
  test(engine + " can inspect one remote API job without replay, including a job with no posted thread", async () => {
    await useTool({ engine }, async read => {
      const status = await read(remote);
      assert.equal(status.jobId, remote);
      assert.equal(status.platform, "googlechat");
      assert.equal(status.status, "completed");
      assert.equal(status.taskStatus, "blocked");
      assert.equal(status.thread, null);
      assert.doesNotMatch(JSON.stringify(status), /-only/);
      const result = await read(remote, "result");
      assert.equal(result.result, "answer-only");
      assert.equal(result.summary, "blocked-only");
      assert.equal(result.request, undefined);
      const exchange = await read(remote, "conversation");
      assert.equal(exchange.request, "request-only Bearer [REDACTED]");
      assert.equal(exchange.result, "answer-only");
      assert.equal((await read(remote, "thread")).messages, null);
      const progress = await read(running);
      assert.equal(progress.thread.key, "spaces/RUN/threads/one");
      assert.equal(progress.status, "running");
      assert.equal(progress.deliveryStatus, "pending");
      assert.equal((await read(running, "thread")).messages, null);
      const denied = await read("ababcdef-234");
      assert.match(denied.error, /No accessible/);
      assert.deepEqual(await read(direct), denied);
      assert.deepEqual(await read(excluded, "result"), denied);
    });
  });
}

test("token owners can inspect local jobs only and the author field of an organization job grants nothing", async () => {
  await useTool({ authorId: "UOWNER" }, async read => {
    assert.equal((await read(local, "result")).result, "answer-only");
    const unknown = await read("ffffffff-fff");
    assert.match(unknown.error, /No accessible API run/);
    assert.deepEqual(await read(remote, "conversation", { channelId: other.channelId, isAdmin: true }), unknown);
    assert.deepEqual(await read(org), unknown);
    assert.ok((await read("00000002")).error);
  });
  await useTool({ authorId: "UMEMBER" }, async read => {
    assert.ok((await read(local)).error);
    assert.ok((await read(org)).error);
  });
});

test("automated, delegated, unverified and mismatched origins cannot inherit a human admin's access", async () => {
  for (const origin of ["api_foreground", "agent_message", "background_agent", "schedule", "msteams_foreground", ""]) {
    await useTool({ origin }, async read => assert.ok((await read(remote, "result")).error));
  }
  await useTool({ principalTrusted: false }, async (_, client) => {
    const out = await client.callTool({ name: "get_run_status", arguments: { job_id: remote } });
    assert.ok(out.isError);
  });
});

test("a caller loses cross-channel access on demotion in the same MCP session", async () => {
  await useTool({}, async read => {
    assert.equal((await read(remote)).status, "completed");
    await setUser("UADMIN", { isAdmin: false });
    try {
      assert.ok((await read(remote)).error);
    } finally {
      await setUser("UADMIN", { isAdmin: true });
    }
  });
});

test("conversation service checks the linked account before reading only the stored Google Chat thread", async () => {
  const { conversationSurface, registerConversationSurface } = await import("../src/platforms/conversation-surface.ts");
  const { setActivityIdentities } = await import("../src/config/activity-identities.js");
  const old = conversationSurface("googlechat");
  await setUser("users/1234", { approved: true, platform: "googlechat" });
  await setActivityIdentities("UADMIN", ["users/1234"]);
  const { createThreadConversationSurface } = await import("../src/platforms/thread-conversation-surface.ts");
  const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
  const calls = [];
  let member = true;
  const connector = {
    platform: "googlechat", post: async () => null,
    threadFor: key => key.startsWith("spaces/RUN/threads/") ? key : null,
    readHistory: async ({ conversationId, threadKey, limit }) => {
      calls.push([conversationId, threadKey, limit]);
      return [{ fromApp: true, text: "thread reply" }];
    },
  };
  registerConversationSurface("googlechat", createThreadConversationSurface({
    platform: "googlechat", connector: () => connector,
    workspaceContext: async ({ channelId, ownerId }) => {
      if (!member || channelId !== other.channelId || ownerId !== "users/1234") throw new Error("not a member");
      return { userIsAdmin: false };
    },
  }));
  try {
    await useTool({}, async read => {
      const out = await read(running, "thread", { threadKey: "wrong", channelId: "wrong" });
      assert.deepEqual(out.messages, [{ from: "Agent", text: "thread reply" }]);
      const invalid = save("00000008-123", other, { slackThread: true, threadKey: "unknown" });
      assert.equal((await read(invalid, "thread")).messages, null);
      await setThreadSudo(other.slug, "spaces/RUN/threads/one", true);
      assert.equal((await read(running, "thread")).messages, null);
      await setThreadSudo(other.slug, "spaces/RUN/threads/one", false);
      member = false;
      assert.equal((await read(running, "thread")).messages, null);
      member = true;
      await setActivityIdentities("UADMIN", []);
      assert.equal((await read(running, "thread")).messages, null);
      assert.deepEqual(calls, [[other.channelId, "spaces/RUN/threads/one", 12]]);
    });
  } finally {
    registerConversationSurface("googlechat", old);
  }
});
