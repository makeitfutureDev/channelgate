// A request sent from a direct message outlives a gateway restart the way a spoken one does: an
// unstarted request runs under the requester's CURRENT access with its own origin, a started one
// is reported and never repeated — and each outcome is also told in the direct message it came from.
import assert from "node:assert/strict";
import test from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { setUser, getChannelEntry, upsertChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { takeStaleRuns } = await load("../src/gateway/active-runs.js");
const { recoverRuns } = await load("../src/slack/run-recovery.ts");
const { saveDelegatedRequest, beginDelegatedExecution, DM_REQUEST_ORIGIN } = await import("../src/gateway/delegated-turn.ts");
const { storedPrivacy } = await import("./fixtures/slack-stored-privacy.ts");

type Post = { channel: string; thread_ts?: string; text: string };

test("restart resumes only unstarted direct-message requests and reports every outcome to the direct message", async () => {
  const channelId = "C_DMREQ", authorId = "U_DMREQ", home = { channelId: "D_DMREQ", threadKey: "700.000001", label: "#dm-restart" };
  await upsertChannelEntry(channelId, { name: "dm-restart", type: "channel" });
  const { slug } = await getChannelEntry(channelId);
  await saveChannelMeta(slug, { access: "approved" });
  await setUser(authorId, { approved: true });
  const base = { slug, channelId, authorId, workspaceId: "T_TEST", isDM: false, text: "continue my queued request", origin: DM_REQUEST_ORIGIN, reportTo: home };
  const THREADS: Record<string, string> = { queued: "71.000001", "already-started": "72.000001", revoked: "73.000001" };
  for (const id of Object.keys(THREADS)) saveDelegatedRequest({ ...base, id, threadKey: THREADS[id], authorId: id === "revoked" ? "U_REVOKED" : authorId });
  assert.ok(beginDelegatedExecution("already-started"));

  const posts: Post[] = [], runs: Record<string, string>[] = [], usage: Record<string, string>[] = [];
  // Slack confirms the stored public channel is public (src/slack/conversation-privacy.ts).
  const client = { chat: { postMessage: async (post: Post) => { posts.push(post); return { ok: true, ts: "91.1" }; } }, ...storedPrivacy };
  await recoverRuns(takeStaleRuns(), {
    slack: { getClient: () => client, snapshot: () => ({ connected: true, teamId: "T_TEST" }) },
    runner: async (args: Record<string, string>) => { runs.push(args); return { content: "recovered request", engine: "claude", usage: { input_tokens: 1 } }; },
    deliver: async () => {}, usageRecorder: async (row: Record<string, string>) => { usage.push(row); },
  });

  assert.deepEqual(runs.map((run) => [run.threadKey, run.authorId, run.origin]), [[THREADS.queued, authorId, DM_REQUEST_ORIGIN]]);
  assert.deepEqual(usage.map((row) => row.taskKind), ["dm-request"]);
  const inThread = (thread: string) => posts.filter((post) => post.channel === channelId && post.thread_ts === thread).map((post) => post.text);
  assert.ok(inThread(THREADS["already-started"]).some((text) => /request from a direct message began\. Its outcome is unknown/.test(text)));
  assert.ok(inThread(THREADS.revoked).some((text) => /could not resume under the requester's current access/.test(text)));
  assert.ok(!posts.some((post) => /interrupted by a gateway restart/.test(post.text)), "a delegated request posts no typed-message restart notice");

  const reported = posts.filter((post) => post.channel === home.channelId);
  assert.equal(reported.length, 3, "one note per request in the direct message");
  assert.ok(reported.every((post) => post.thread_ts === home.threadKey));
  assert.equal(reported.filter((post) => /Finished in #dm-restart/.test(post.text) && /recovered request/.test(post.text)).length, 1);
  assert.equal(reported.filter((post) => /did not finish/.test(post.text) && /outcome is unknown/.test(post.text)).length, 1);
  assert.equal(reported.filter((post) => /did not finish/.test(post.text) && /current access/.test(post.text)).length, 1);
  assert.deepEqual(takeStaleRuns(), []);
});

test("a request whose thread became a sudo thread across the restart is refused with nothing posted there", async () => {
  const { setThreadSudo } = await load("../src/gateway/thread-engine.js");
  const { DELEGATED_SUDO_REFUSAL } = await import("../src/gateway/delegated-sudo.ts");
  const channelId = "C_DMSUDO", authorId = "U_DMSUDO", thread = "74.000001", home = { channelId: "D_DMSUDO", threadKey: "701.000001", label: "#dm-sudo" };
  await upsertChannelEntry(channelId, { name: "dm-sudo", type: "channel" });
  const { slug } = await getChannelEntry(channelId);
  await saveChannelMeta(slug, { access: "approved" });
  await setUser(authorId, { approved: true, isAdmin: true });
  saveDelegatedRequest({ id: "now-sudo", slug, channelId, authorId, workspaceId: "T_TEST", isDM: false, text: "check the disk", origin: DM_REQUEST_ORIGIN, reportTo: home, threadKey: thread });
  await setThreadSudo(slug, thread, true);

  const posts: Post[] = [], runs: unknown[] = [];
  const client = { chat: { postMessage: async (post: Post) => { posts.push(post); return { ok: true, ts: "92.1" }; } }, ...storedPrivacy };
  await recoverRuns(takeStaleRuns(), {
    slack: { getClient: () => client, snapshot: () => ({ connected: true, teamId: "T_TEST" }) },
    runner: async (args: unknown) => { runs.push(args); return { content: "ran", engine: "claude" }; },
    deliver: async () => {}, usageRecorder: async () => {},
  });
  assert.equal(runs.length, 0, "nothing runs");
  assert.deepEqual(posts.filter((post) => post.channel === channelId), [], "nothing is posted in the sudo thread");
  const reported = posts.filter((post) => post.channel === home.channelId);
  assert.equal(reported.length, 1);
  assert.ok(reported[0].text.includes(DELEGATED_SUDO_REFUSAL));
  assert.deepEqual(takeStaleRuns(), []);
  await setThreadSudo(slug, thread, false);
});

test("a recovered direct-message request that fails is told in both places once", async () => {
  const channelId = "C_DMFAIL", authorId = "U_DMFAIL", home = { channelId: "D_DMFAIL", threadKey: "701.000001", label: "#dm-fail" };
  await upsertChannelEntry(channelId, { name: "dm-fail", type: "channel" });
  const { slug } = await getChannelEntry(channelId);
  await saveChannelMeta(slug, { access: "approved" });
  await setUser(authorId, { approved: true });
  saveDelegatedRequest({ id: "dm-fail", slug, channelId, authorId, workspaceId: "T_TEST", isDM: false, threadKey: "55.5", text: "try", origin: DM_REQUEST_ORIGIN, reportTo: home });
  const posts: Post[] = [];
  const client = { chat: { postMessage: async (post: Post) => { posts.push(post); return { ok: true, ts: "92.1" }; } }, ...storedPrivacy };
  await recoverRuns(takeStaleRuns(), {
    slack: { getClient: () => client, snapshot: () => ({ connected: true, teamId: "T_TEST" }) },
    runner: async () => { throw new Error("the engine is signed out"); },
    deliver: async () => {}, usageRecorder: async () => {},
  });
  assert.ok(posts.some((post) => post.channel === channelId && /failed: the engine is signed out/.test(post.text)));
  const reported = posts.filter((post) => post.channel === home.channelId);
  assert.equal(reported.length, 1);
  assert.match(reported[0].text, /did not finish.*failed after a gateway restart: the engine is signed out/s);
  assert.deepEqual(takeStaleRuns(), []);
});
