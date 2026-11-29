import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { renameAgentSession, resetAgentSessionsMode } = await import("../src/slack/agent-sessions.js");
const { createForkThread } = await import("../src/slack/fork-thread.js");
const { pendingForkThreads } = await import("../src/slack/fork-state.js");
const { readEvents } = await import("../src/util/logger.js");
const title = "Private request text must stay out of audit diagnostics";
const records = channel => readEvents({ limit: 100 }).filter(row => row.channel === channel).reverse();
beforeEach(() => resetAgentSessionsMode());

test("title audit correlates native acceptance and echoed-title agreement without storing the title", async () => {
  const channel = "C_TITLE_AUDIT_OK";
  const client = { apiCall: async () => ({ ok: true, title }) };
  assert.equal(await renameAgentSession(client, { channel, threadTs: "1.1", title }), true);
  const rows = records(channel);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "slack_session_title_write");
  assert.equal(rows[0].method, "agents.sessions.rename");
  assert.equal(rows[0].threadKey, "1.1");
  assert.equal(rows[0].accepted, true);
  assert.equal(rows[0].returnedTitleMatches, true);
  assert.ok(!JSON.stringify(rows).includes(title));
});

test("title audit distinguishes an accepted but mismatching remote title", async () => {
  const channel = "C_TITLE_AUDIT_MISMATCH";
  await renameAgentSession({ apiCall: async () => ({ ok: true, title: "" }) }, { channel, threadTs: "1.2", title });
  assert.equal(records(channel)[0]?.returnedTitleMatches, false);
});

test("title audit retains a thread refusal without changing the process fallback", async () => {
  const channel = "C_TITLE_AUDIT_REFUSED";
  const client = { apiCall: async () => { throw Object.assign(new Error(title), { data: { error: "session_not_found", token: title } }); } };
  assert.equal(await renameAgentSession(client, { channel, threadTs: "2.1", title }), false);
  const rows = records(channel);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].accepted, false);
  assert.equal(rows[0].error, "session_not_found");
  assert.ok(!JSON.stringify(rows).includes(title));
});

test("title audit records native capability failure and the actual legacy outcome", async () => {
  const channel = "C_TITLE_AUDIT_LEGACY";
  const client = { apiCall: async method => {
    if (method.startsWith("agents.")) throw Object.assign(new Error(title), { data: { error: "unknown_method" } });
    return { ok: true };
  } };
  assert.equal(await renameAgentSession(client, { channel, threadTs: "3.1", title }), true);
  const rows = records(channel);
  assert.deepEqual(rows.map(row => [row.method, row.accepted, row.error]), [
    ["agents.sessions.rename", false, "unknown_method"],
    ["assistant.threads.setTitle", true, undefined],
  ]);
  assert.ok(!("returnedTitleMatches" in rows[1]), "legacy responses do not echo a title");
});

test("title audit never copies arbitrary exception data into the log", async () => {
  const channel = "C_TITLE_AUDIT_UNKNOWN";
  const client = { apiCall: async () => { throw Object.assign(new Error(title), { code: title, data: { error: title } }); } };
  await renameAgentSession(client, { channel, threadTs: "4.1", title });
  assert.equal(records(channel)[0]?.error, "request_failed");
  assert.ok(!JSON.stringify(records(channel)).includes(title));
});

test("fork audit records initialization before its title write and opening request", async () => {
  const channel = "C_TITLE_AUDIT_FORK", slug = "title-audit-fork", forkKey = "5.1";
  let atRequest;
  const client = {
    chat: { postMessage: async payload => {
      if (payload.thread_ts) atRequest = records(channel);
      return { ts: payload.thread_ts ? "5.2" : forkKey };
    } },
    apiCall: async () => ({ ok: true }),
  };
  try {
    await createForkThread(client, { channelId: channel, slug, sourceThreadTs: "5.0", authorId: "UFORK", botUserId: "UBOT", title, activityTitle: title, sourceUrl: "https://slack.test/source", engine: "codex" });
    assert.deepEqual(atRequest?.map(row => row.event), ["slack_fork_session_initialized", "slack_session_title_write"]);
    assert.equal(atRequest[0].statusAccepted, true);
    assert.equal(atRequest[0].nativeStatus, "active");
    assert.equal(atRequest[0].threadKey, forkKey);
    assert.ok(!JSON.stringify(atRequest).includes(title));
  } finally { pendingForkThreads.delete(`${slug}::${forkKey}`); }
});
