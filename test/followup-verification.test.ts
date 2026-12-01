import { test } from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
import { beforeDeadline, verifyFollowups } from "../src/gateway/followup-verification.ts";
import { followupReadClient } from "../src/gateway/followup-read-client.ts";
import slack from "@slack/bolt";

ensureTestEnv();
const { recordActivity, pendingForUser, buildPendingReportForUser, sendDigest, getDigestSnapshot } = await import("../src/gateway/followups.js");
const { getDb } = await import("../src/db/index.js");
const { verifyFollowupCompletion } = await import("../src/gateway/followup-completion.ts");
const { indexSlackThread, getSlackThread } = await import("../src/gateway/slack-threads.js");
const BOT = "BOT";

function seed(user: string, count: number) {
  for (let i = 1; i <= count; i++) {
    const row = { channelId: user, channelName: `source-${i}`, slug: user, threadTs: String(i) };
    recordActivity({ ...row, userId: user, isBot: false, aiTurn: true, text: `question-${i}`, tsMs: i * 1000 });
    recordActivity({ ...row, userId: BOT, isBot: true, aiTurn: true, text: "answer", tsMs: i * 1000 + 1 });
  }
}

test("large mixed backlog returns verified rows and exact unchecked count without dismissals", async () => {
  const user = "U_MIXED";
  seed(user, 448);
  const calls: string[] = [];
  const c = {
    conversations: { replies: async ({ ts }: { ts: string }) => {
      calls.push(ts);
      if (ts === "2" || ts === "4") throw new Error("unavailable");
      return { messages: [{ ts, reactions: ts === "3" ? [{ name: "white_check_mark", count: 1 }] : [] }] };
    }, open: async () => ({ channel: { id: "D_MIXED" } }) },
    chat: {
      getPermalink: async ({ message_ts }: { message_ts: string }) => ({ permalink: `https://slack.test/${message_ts}` }),
      postMessage: async ({ text }: { text: string }) => { posted = text; return { ts: "500" }; },
    },
  };
  let posted = "";
  const report = await buildPendingReportForUser(c, user, BOT, 500_000);
  assert.equal(calls.length, 28);
  assert.match(report, /decision in 25 threads/);
  assert.match(report, /couldn’t check 422 threads/);
  assert.match(report, /slack.test\/1\|source-1/);
  assert.match(report, /slack.test\/28\|source-28/);
  for (const skipped of [2, 3, 4, 29]) assert.doesNotMatch(report, new RegExp(`slack.test/${skipped}\\|`));
  assert.equal(pendingForUser(user, BOT).length, 448);
  assert.equal(getDb().prepare("SELECT count(*) AS n FROM followup_done WHERE user_id = ?").get(user)?.n, 0);
  assert.equal(await sendDigest(c, user, BOT, 500_000), 25);
  assert.match(posted, /couldn’t check 422 threads/);
  const snapshot = getDigestSnapshot("D_MIXED", "500");
  assert.equal(snapshot.threads.length, 25);
  assert.deepEqual(snapshot.threads.map((r: { threadTs: string }) => r.threadTs),
    Array.from({ length: 28 }, (_, i) => String(i + 1)).filter((ts) => !["2", "3", "4"].includes(ts)));
});

test("all failed checks are bounded and disclosed, while truly empty keeps the friendly note", async () => {
  seed("U_FAILED", 200);
  let calls = 0;
  const c = { conversations: { replies: async () => { calls++; throw new Error("unavailable"); } } };
  const report = await buildPendingReportForUser(c, "U_FAILED", BOT);
  assert.equal(calls, 50);
  assert.match(report, /couldn’t check 200 threads/);
  assert.doesNotMatch(report, /Nothing pending/);
  assert.equal(await sendDigest(c, "U_FAILED", BOT, Date.now()), 0);
  assert.match(await buildPendingReportForUser(c, "U_EMPTY", BOT), /Nothing pending/);
});

test("verification preserves candidate order despite out-of-order reads, with three in flight", async () => {
  let active = 0;
  let peak = 0;
  const candidates = Array.from({ length: 100 }, (_, i) => i);
  const result = await verifyFollowups(candidates, async (n) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, n % 3));
    active--;
    return false;
  });
  assert.equal(peak, 3);
  assert.deepEqual(result, { pending: candidates.slice(0, 25), unverified: 75, nextIndex: null });
});

test("deadline stops hung verification and late results remain unverified", async () => {
  let finish!: (value: boolean) => void;
  let calls = 0;
  const result = await verifyFollowups([1, 2, 3, 4], () => {
    calls++;
    return new Promise<boolean>((resolve) => { finish = resolve; });
  }, { budgetMs: 20 });
  assert.deepEqual(result, { pending: [], unverified: 4, nextIndex: 3 });
  assert.equal(calls, 3);
  finish(false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result, { pending: [], unverified: 4, nextIndex: 3 });
});

test("long threads defer without partial completion writes", async () => {
  seed("U_LONG", 1);
  let calls = 0;
  const c = { conversations: { replies: async ({ cursor }: { cursor?: string }) => ({
    messages: [{ ts: "1", reactions: [{ name: "white_check_mark", count: 1 }] }],
    response_metadata: { next_cursor: ++calls === 3 ? "" : cursor ? "page-2" : "page-1" },
  }) } };
  assert.match(await buildPendingReportForUser(c, "U_LONG", BOT), /couldn’t check 1 thread/);
  assert.equal(calls, 2);
  assert.equal(pendingForUser("U_LONG", BOT).length, 1);
  assert.match(await buildPendingReportForUser(c, "U_LONG", BOT), /Nothing pending/);
  assert.equal(calls, 3);
});

test("a repeated request reaches readable sources behind 50 failing oldest threads", async () => {
  seed("U_ROTATE", 100);
  const c = {
    conversations: { replies: async ({ ts }: { ts: string }) => {
      if (Number(ts) <= 50) throw new Error("unavailable");
      return { messages: [{ ts }] };
    } },
    chat: { getPermalink: async () => ({ permalink: "" }) },
  };
  assert.match(await buildPendingReportForUser(c, "U_ROTATE", BOT), /couldn’t check 100 threads/);
  const second = await buildPendingReportForUser(c, "U_ROTATE", BOT);
  assert.match(second, /decision in 25 threads/);
  assert.match(second, /source-51 ·/);
  assert.match(second, /couldn’t check 75 threads/);
});

test("long-thread pagination resumes across daily digest intervals", async (t) => {
  const cursors: Array<string | undefined> = [];
  const c = { conversations: { replies: async (args?: Record<string, unknown>) => {
    const cursor = args?.cursor as string | undefined;
    cursors.push(cursor);
    return { messages: [{ ts: cursor || "1" }], response_metadata: {
      next_cursor: cursor === "page-2" ? "" : cursor ? "page-2" : "page-1",
    } };
  } } };
  await assert.rejects(verifyFollowupCompletion(c, "C_DAILY", "1", Date.now() + 1000), /page budget exceeded/);
  const tomorrow = Date.now() + 24 * 60 * 60_000;
  t.mock.method(Date, "now", () => tomorrow);
  assert.equal(await verifyFollowupCompletion(c, "C_DAILY", "1", tomorrow + 1000), false);
  assert.deepEqual(cursors, [undefined, "page-1", "page-2"]);
});

test("an inspection response after its deadline cannot persist completion", async () => {
  indexSlackThread({ channelId: "C_LATE", slug: "late", root: { ts: "1", user: "U_LATE", text: "question" } });
  const before = getSlackThread("C_LATE", "1");
  let release!: () => void;
  const c = { conversations: { replies: async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    return { messages: [{ ts: "1", reactions: [{ name: "white_check_mark", count: 1 }] }] };
  } } };
  await assert.rejects(verifyFollowupCompletion(c, "C_LATE", "1", Date.now() + 20), /budget exceeded/);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(getSlackThread("C_LATE", "1"), before);
});

test("expired permalink budget never starts another lookup", async () => {
  let calls = 0;
  await assert.rejects(beforeDeadline(async () => { calls++; return "link"; }, Date.now() - 1), /budget exceeded/);
  assert.equal(calls, 0);
});

test("a slow permalink falls back to the verified source label within the report budget", async () => {
  seed("U_SLOW_LINK", 1);
  const c = {
    conversations: { replies: async () => ({ messages: [{ ts: "1" }] }) },
    chat: { getPermalink: () => new Promise<never>(() => {}) },
  };
  const started = Date.now();
  const report = await buildPendingReportForUser(c, "U_SLOW_LINK", BOT);
  assert.match(report, /decision in 1 thread/);
  assert.match(report, /source-1 ·/);
  assert.ok(Date.now() - started < 8_000);
});

test("SDK follow-up reads fail promptly on 429 and honor Retry-After on repeated reports", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("limited", { status: 429, headers: { "retry-after": "60" } });
  };
  try {
    const source = new slack.webApi.WebClient("test-bot-token", { slackApiUrl: "https://slack.test/api/" });
    const reader = followupReadClient(source);
    assert.notEqual(source, reader);
    assert.equal(followupReadClient(source), reader);
    await assert.rejects(reader.conversations.replies({ channel: "C", ts: "1" }));
    await assert.rejects(reader.conversations.replies({ channel: "C", ts: "2" }));
    assert.equal(calls, 1);
    assert.equal(reader.token, source.token);
    assert.equal(reader.slackApiUrl, source.slackApiUrl);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
