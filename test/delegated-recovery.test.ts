// A request sent into a Microsoft Teams or Google Chat conversation (from a direct message or a
// voice call) outlives a gateway restart: the default chat system's turn recovery leaves it alone,
// this recovery waits for the request's own chat system, checks the acting account's access again,
// runs an unstarted request exactly once and never repeats a started one. The result is reported
// to the place the request came from, which may be on another chat system.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { takeStaleRuns, listActiveRuns } = await load("../src/gateway/active-runs.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const threads = await load("../src/gateway/platform-threads.js");
const { saveDelegatedRequest, beginDelegatedExecution, canResumeDelegated, reportDelegatedResult, resumeDelegatedTurn, DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN } = await import("../src/gateway/delegated-turn.ts");
const { createDelegatedRecovery, takeStaleDelegatedRuns, isForeignDelegatedRun } = await import("../src/gateway/delegated-recovery.ts");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { registerConversationSurface } = await import("../src/platforms/conversation-surface.ts");
const { createThreadConversationSurface } = await import("../src/platforms/thread-conversation-surface.ts");
const { runQueue } = await import("../src/gateway/thread-turn-owner.ts");

const TEAMS = "teams:19:abc@thread.tacv2", THREAD = "1700000000001", ME = "29:me", HOME = { channelId: "D_HOME", threadKey: "700.000001", label: "#finance · Microsoft Teams" };
const members = new Set<string>();
const state = { teams: false, roster: true };
const teamsPosts: any[] = [], teamsEdits: any[] = [], slackPosts: any[] = [];
const connector = {
  platform: "msteams", workingText: "_Working on it…_", deliveryIdentity: "msteams:bot", ready: () => state.teams,
  post: async (message: any) => { teamsPosts.push(message); return { messageId: `t${teamsPosts.length}`, conversationId: message.conversationId, threadKey: message.threadKey || "" }; },
  edit: async (message: any) => { teamsEdits.push(message); },
  readHistory: async () => [], threadFor: (key: string) => /^\d+$/.test(key) ? key : "", supportsThreads: () => true,
};
// The Teams surface of this process, on a scripted connector and roster.
registerConversationSurface("msteams", createThreadConversationSurface({ platform: "msteams", connector: () => connector,
  workspaceContext: async ({ ownerId }: { ownerId: string }) => {
    if (!state.roster) throw Object.assign(new Error("Graph is down"), { status: 503 });
    if (!members.has(ownerId)) throw Object.assign(new Error("not a member"), { code: "access_refused" });
    return { userIsAdmin: false };
  } }));
const slackClient = { chat: { postMessage: async (post: any) => { slackPosts.push(post); return { ok: true, ts: "91.1" }; }, getPermalink: async () => ({ permalink: "" }) } };

let slug = "";
const request = (id: string, extra: Record<string, unknown> = {}) => ({ id, slug, channelId: TEAMS, threadKey: THREAD, authorId: ME, workspaceId: "", isDM: false, text: "close the quarter", origin: DM_REQUEST_ORIGIN, reportTo: HOME, ...extra });
const rowOf = (id: string) => { const row = getDb().prepare("SELECT data FROM active_runs WHERE id=?").get(id) as { data?: string } | undefined; return row?.data ? JSON.parse(row.data) : null; };

function recovery(stale: any[], overrides: Record<string, unknown> = {}) {
  const runs: any[] = [], usage: any[] = [], logs: any[] = [];
  const service = createConversationService({
    runner: async (args: any) => { runs.push(args); return { content: "Quarter closed.", engine: "claude", usage: { input_tokens: 1 } }; },
    record: async (row: any) => { usage.push(row); },
  } as any);
  const recover = createDelegatedRecovery(stale, { service, log: async (kind: string, data: Record<string, unknown>) => { logs.push({ kind, ...data }); }, ...overrides });
  return { recover, runs, usage, logs };
}

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "users", "active_runs", "turn_answers", "platform_threads", "platform_thread_messages", "platform_thread_participants"]) getDb().exec(`DELETE FROM ${table}`);
  teamsPosts.length = teamsEdits.length = slackPosts.length = 0;
  members.clear(); members.add(ME);
  Object.assign(state, { teams: false, roster: true });
  resetTransports();
  registerTransport("slack", { getClient: () => slackClient, snapshot: () => ({ connected: true, teamId: "T_TEST", botUserId: "U_BOT" }) });
  await upsertChannelEntry(TEAMS, { name: "finance", type: "channel" });
  ({ slug } = await getChannelEntry(TEAMS));
  await saveChannelMeta(slug, { access: "approved" });
  await setUser(ME, { approved: true, isAdmin: false, name: "Tiberiu", platform: "msteams" });
  threads.recordPlatformThreadRequest({ channelId: TEAMS, slug, threadKey: THREAD, messageId: "root", userId: ME, title: "Quarter close", opened: true, threaded: true, at: 1_000 });
});

test("the default chat system's turn recovery leaves another chat system's delegated requests alone", async () => {
  await upsertChannelEntry("C_SLACK", { name: "ops", type: "channel" });
  const slack = await getChannelEntry("C_SLACK");
  saveDelegatedRequest(request("teams-dm"));
  saveDelegatedRequest(request("teams-voice", { origin: VOICE_CALL_ORIGIN, reportTo: null }));
  saveDelegatedRequest(request("slack-dm", { channelId: "C_SLACK", slug: slack.slug, threadKey: "55.000001", authorId: "U_ME" }));
  saveDelegatedRequest(request("broken", { threadKey: "" }));
  assert.equal(isForeignDelegatedRun(rowOf("teams-dm")), true);
  assert.equal(isForeignDelegatedRun(rowOf("slack-dm")), false);
  assert.equal(isForeignDelegatedRun({ origin: "slack", channelId: TEAMS }), false, "an ordinary typed turn is the durable inbox's");

  assert.deepEqual(takeStaleRuns().map((rec: any) => rec.id), ["slack-dm"]);
  assert.equal(rowOf("teams-dm").recoveryPending, undefined, "not stamped, not dropped");
  const stale = takeStaleDelegatedRuns();
  assert.deepEqual(stale.map((rec) => rec.id), ["teams-dm", "teams-voice"]);
  assert.equal(rowOf("broken"), null, "a request that can never be replayed reaches its end");
  assert.equal(rowOf("teams-dm").recoveryPending, true);
  assert.equal(listActiveRuns().some((run: any) => run.id === "teams-dm"), false, "a request waiting to be resumed is not shown as running");
});

test("an unstarted request waits for its chat system, then runs once as the account it was accepted for and reports to where it came from", async () => {
  saveDelegatedRequest(request("queued"));
  const { recover, runs, usage, logs } = recovery(takeStaleDelegatedRuns());
  assert.equal(await recover.tick(), 1, "Microsoft Teams is not connected yet: the request waits");
  await recover.settled();
  assert.deepEqual([runs.length, teamsPosts.length, rowOf("queued")?.recoveryPending], [0, 0, true]);

  state.teams = true;
  assert.equal(await recover.tick(), 0);
  await recover.settled();
  assert.deepEqual(runs.map((run) => [run.channelId, run.threadKey, run.authorId, run.origin, run.text]), [[TEAMS, THREAD, ME, DM_REQUEST_ORIGIN, "close the quarter"]]);
  assert.deepEqual(usage.map((row) => [row.taskKind, row.authorId]), [["dm-request", ME]]);
  assert.equal(teamsPosts.some((post) => /via direct message/.test(String(post.text))), false, "the request line was posted when the request was accepted, never again");
  assert.deepEqual([teamsPosts[0].conversationId, teamsPosts[0].threadKey, teamsPosts[0].text], [TEAMS, THREAD, "_Working on it…_"]);
  assert.equal([...teamsEdits, ...teamsPosts.slice(1)].some((message) => String(message.text).includes("Quarter closed.")), true, "the answer is delivered in the Teams thread");
  // The pointer back goes to the direct message, on the chat system the person asked from.
  assert.equal(slackPosts.length, 1);
  assert.deepEqual([slackPosts[0].channel, slackPosts[0].thread_ts], [HOME.channelId, HOME.threadKey]);
  assert.match(slackPosts[0].text, /Finished in #finance · Microsoft Teams/);
  assert.match(slackPosts[0].text, /Quarter closed\./);
  assert.equal(rowOf("queued"), null);
  assert.deepEqual(logs.map((log) => [log.kind, log.origin]), [["run_recover", DM_REQUEST_ORIGIN]]);
  assert.equal(runQueue.hasRun(`${slug}::${THREAD}`, "queued"), false, "the thread is free again");
  assert.equal(await recover.tick(), 0);
  await recover.settled();
  assert.equal(runs.length, 1, "never twice");
});

test("a request that had started is never run again, and one whose account lost access is refused in words", async () => {
  await setUser("29:gone", { approved: true, isAdmin: false, name: "Gone", platform: "msteams" });
  saveDelegatedRequest(request("started"));
  assert.ok(beginDelegatedExecution("started"));
  saveDelegatedRequest(request("revoked", { authorId: "29:gone", threadKey: "1700000000002" }));
  saveDelegatedRequest(request("voice-started", { origin: VOICE_CALL_ORIGIN, reportTo: null, threadKey: "1700000000003" }));
  assert.ok(beginDelegatedExecution("voice-started"));
  state.teams = true;
  const { recover, runs } = recovery(takeStaleDelegatedRuns());
  assert.equal(await recover.tick(), 0);
  await recover.settled();

  assert.equal(runs.length, 0);
  const inThread = (thread: string) => teamsPosts.filter((post) => post.conversationId === TEAMS && post.threadKey === thread).map((post) => String(post.text));
  assert.ok(inThread(THREAD).some((text) => /request from a direct message began\. Its outcome is unknown/.test(text)));
  assert.ok(inThread("1700000000002").some((text) => /could not resume under the requester's current access/.test(text)));
  assert.ok(inThread("1700000000003").some((text) => /voice task began\. Its outcome is unknown/.test(text)));
  assert.equal(slackPosts.length, 2, "each direct-message request says how it ended; a voice call has nowhere to report");
  assert.ok(slackPosts.every((post) => /did not finish/.test(post.text)));
  assert.deepEqual(takeStaleDelegatedRuns(), []);
});

test("access that cannot be checked is waited for, never guessed", async () => {
  saveDelegatedRequest(request("unsure"));
  // The roster of the conversation cannot be read (throttled, a 5xx): that is not a refusal.
  Object.assign(state, { teams: true, roster: false });
  const { recover, runs } = recovery(takeStaleDelegatedRuns());
  assert.equal(await recover.tick(), 0);
  await recover.settled();
  assert.deepEqual([runs.length, recover.pending(), teamsPosts.length, rowOf("unsure")?.recoveryPending], [0, 1, 0, true], "put back to wait, the thread is told nothing yet");
  state.roster = true;
  await recover.tick();
  await recover.settled();
  assert.equal(runs.length, 1);
  assert.equal(recover.pending(), 0);
});

test("a request whose access can never be checked, or whose recovery keeps failing, ends with a message instead of waiting for ever", async () => {
  saveDelegatedRequest(request("stuck"));
  saveDelegatedRequest(request("failing", { threadKey: "1700000000002" }));
  threads.recordPlatformThreadRequest({ channelId: TEAMS, slug, threadKey: "1700000000002", messageId: "root2", userId: ME, title: "Second", opened: true, threaded: true, at: 1_000 });
  Object.assign(state, { teams: true, roster: false });
  let throws = 0;
  const { recover, runs, logs } = recovery(takeStaleDelegatedRuns(), {
    canResume: async (client: unknown, rec: any) => { if (rec.id === "failing") { throws += 1; throw new TypeError("database is locked"); } return canResumeDelegated(client, rec); } });
  for (let pass = 0; pass < 19; pass++) { await recover.tick(); await recover.settled(); }
  assert.deepEqual([runs.length, recover.pending(), teamsPosts.length], [0, 2, 0], "still waiting, still silent");
  await recover.tick();
  await recover.settled();
  assert.deepEqual([runs.length, recover.pending(), rowOf("stuck"), rowOf("failing")], [0, 0, null, null]);
  assert.deepEqual(teamsPosts.map((post) => [post.threadKey, post.text]).sort(), [
    ["1700000000001", "The queued request from a direct message could not resume under the requester's current access."],
    ["1700000000002", "The queued request from a direct message could not resume under the requester's current access."]]);
  assert.equal(slackPosts.length, 2, "and each is reported to where it was asked");
  assert.equal(throws, 20);
  assert.equal(await recover.tick(), 0, "nothing is tried again after its end");
});

test("a recovery step that fails is tried again, and a request that began meanwhile is reported, never run twice", async () => {
  saveDelegatedRequest(request("flaky"));
  saveDelegatedRequest(request("began", { threadKey: "1700000000002" }));
  threads.recordPlatformThreadRequest({ channelId: TEAMS, slug, threadKey: "1700000000002", messageId: "root2", userId: ME, title: "Second", opened: true, threaded: true, at: 1_000 });
  state.teams = true;
  let fail = true;
  // The step fails after access was confirmed, where nothing inside it expects a failure.
  const queue = Object.assign(Object.create(runQueue), { acquire: (key: string, handle: unknown) => { if (fail) throw new TypeError("database is locked"); return runQueue.acquire(key, handle as never); } });
  const { recover, runs, logs } = recovery(takeStaleDelegatedRuns(), { queue });
  await recover.tick();
  await recover.settled();
  assert.deepEqual([runs.length, recover.pending(), teamsPosts.length], [0, 2, 0]);
  assert.equal(logs.filter((entry) => entry.kind === "run_recover_failed").length, 2);
  fail = false;
  assert.equal(beginDelegatedExecution("began"), true);
  await recover.tick();
  await recover.settled();
  assert.deepEqual(runs.map((run) => run.threadKey), [THREAD]);
  assert.deepEqual(teamsPosts.filter((post) => post.threadKey === "1700000000002").map((post) => post.text),
    ["The gateway restarted after this request from a direct message began. Its outcome is unknown. Check the thread before requesting it again."]);
  assert.deepEqual([recover.pending(), rowOf("flaky"), rowOf("began")], [0, null, null]);
});

test("a request asked through a linked account resumes only while the link still stands, and replays what the engine was to receive", async () => {
  await setUser("U_OWNER", { approved: true, isAdmin: false, name: "Tiberiu", activityIdentities: [ME] });
  saveDelegatedRequest(request("linked", { requestedBy: "U_OWNER", engineText: "close the quarter\n\n[Direct message note]" }));
  saveDelegatedRequest(request("unlinked", { threadKey: "1700000000002", requestedBy: "U_STRANGER" }));
  threads.recordPlatformThreadRequest({ channelId: TEAMS, slug, threadKey: "1700000000002", messageId: "root2", userId: ME, title: "Second", opened: true, threaded: true, at: 1_000 });
  state.teams = true;
  assert.equal(await canResumeDelegated(null, rowOf("linked")), true);
  assert.equal(await canResumeDelegated(null, rowOf("unlinked")), false, "the acting account is fine; the link behind the request is not there");
  const { recover, runs } = recovery(takeStaleDelegatedRuns());
  await recover.tick();
  await recover.settled();
  assert.deepEqual(runs.map((run) => [run.threadKey, run.authorId, run.text]), [[THREAD, ME, "close the quarter\n\n[Direct message note]"]]);
  assert.deepEqual(teamsPosts.filter((post) => post.threadKey === "1700000000002").map((post) => post.text),
    ["The queued request from a direct message could not resume under the requester's current access."]);
  assert.equal(rowOf("unlinked"), null);
});

test("an answer saved before the restart is left to the saved-answer delivery, and a chat system this build no longer has ends the request", async () => {
  saveDelegatedRequest(request("answered"));
  getDb().prepare("UPDATE active_runs SET data=json_set(data,'$.replySaved',json('true')) WHERE id='answered'").run();
  state.teams = true;
  const { recover, runs } = recovery(takeStaleDelegatedRuns());
  await recover.tick(); await recover.settled();
  assert.deepEqual([runs.length, teamsPosts.length, rowOf("answered")], [0, 0, null]);

  saveDelegatedRequest(request("orphan"));
  const gone = recovery(takeStaleDelegatedRuns(), { connection: () => { throw Object.assign(new Error("not available"), { status: 501 }); } });
  assert.equal(await gone.recover.tick(), 0);
  assert.equal(rowOf("orphan"), null);
});

test("the timer keeps asking while a request waits and stops when none does", async () => {
  saveDelegatedRequest(request("later"));
  const { recover, runs } = recovery(takeStaleDelegatedRuns());
  recover.start({ firstMs: 5, repeatMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(runs.length, 0);
  state.teams = true;
  for (let i = 0; i < 100 && !runs.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await recover.settled();
  recover.stop();
  assert.deepEqual([runs.length, recover.pending(), rowOf("later")], [1, 0, null]);
});

test("a resumed request takes its place in the thread's queue without writing a second row, and each side of a report uses its own chat system", async () => {
  const rec = request("resume");
  saveDelegatedRequest(rec);
  const before = rowOf("resume");
  const reservation = resumeDelegatedTurn(runQueue, rec);
  assert.deepEqual([reservation.key, reservation.handle.runId, reservation.handle.recovery, reservation.handle.authorId, reservation.handle.voice], [`${slug}::${THREAD}`, "resume", true, ME, false]);
  await reservation.acquired;
  assert.deepEqual(rowOf("resume"), before);
  runQueue.release(reservation.key, reservation.handle);

  // The access check asks the thread's own chat system even when it is handed another one's client.
  state.teams = true;
  assert.equal(await canResumeDelegated(slackClient, rec), true);
  members.delete(ME);
  assert.equal(await canResumeDelegated(slackClient, rec), false);
  members.add(ME);
  state.roster = false;
  await assert.rejects(canResumeDelegated(null, rec), /Microsoft Teams membership verification is temporarily unavailable/, "a roster that cannot be read admits nobody and is not a refusal either");
  state.roster = true;
  // A Teams request reported to a Slack direct message, and a Slack request reported to a Teams one.
  assert.equal(await reportDelegatedResult(connector, rec, { result: { content: "Done." } }), true);
  assert.deepEqual([slackPosts.at(-1).channel, slackPosts.at(-1).thread_ts], [HOME.channelId, HOME.threadKey]);
  const teamsHome = { channelId: "teams:19:dm-thread", threadKey: "teams:19:dm-thread", label: "#ops" };
  assert.equal(await reportDelegatedResult(slackClient, { channelId: "C_SLACK", threadKey: "55.000001", reportTo: teamsHome }, { failure: "it was stopped" }), true);
  assert.deepEqual([teamsPosts.at(-1).conversationId, teamsPosts.at(-1).threadKey], [teamsHome.channelId, teamsHome.threadKey]);
  assert.match(String(teamsPosts.at(-1).text), /did not finish/);
  state.teams = false;
  assert.equal(await reportDelegatedResult(slackClient, { channelId: "C_SLACK", threadKey: "55.000001", reportTo: teamsHome }, { failure: "x" }), false, "no connection: nothing is posted, nothing is thrown");
});
