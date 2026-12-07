// A request asked through an intermediary never runs in a `/sudo` thread (src/gateway/delegated-sudo.ts).
//
// `/sudo` is the posture of one thread for what an organization admin TYPES there. The agent in a
// person's direct message (`my_conversations` send, origin dm_request) and a voice call's task
// (origin voice_call) are delegated: the conversation service refuses them before anything is
// posted or queued, `run()` refuses one that waited while its thread became a sudo thread, and the
// run core refuses every delegated turn in a sudo thread before the runtime is resolved. Every
// other sudo path still gets the host for a current admin. The voice door's own case is in
// test/voice-calls.test.js.
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta, defaultChannelMeta } = await load("../src/config/store.js");
const { saveSettings } = await load("../src/config/settings.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { setThreadSudo } = await load("../src/gateway/thread-engine.js");
const { runMessage, setRuntimeResolver } = await load("../src/gateway/run.js");
const { createFakeRuntimeBackend, fakeTarget } = await load("./runtime-fake.js");
const { testLicenseEnv } = await load("./helpers.js");
const { createConversationService } = await import("../src/gateway/conversations.ts");
const { createDmConversations } = await import("../src/gateway/dm-conversations.ts");
const { DELEGATED_SUDO_REFUSAL, isSudoThread } = await import("../src/gateway/delegated-sudo.ts");
const { recheckSudoAuthority } = await import("../src/gateway/run-stages/settings.ts");
const { refuseUnauthorizedSudo } = await import("../src/gateway/run-stages/harness.ts");
const { isRefusal } = await import("../src/gateway/run-stages/pipeline.ts");
const { DELEGATED_ORIGINS, RUN_ORIGINS, isDelegatedOrigin } = await import("../src/gateway/origins.ts");
const { createDelegatedRecovery } = await import("../src/gateway/delegated-recovery.ts");
const { saveDelegatedRequest, DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN } = await import("../src/gateway/delegated-turn.ts");

const HOME = "900.000001", SUDO = "55.000001", PLAIN = "44.000001";

async function channel(id: string, { type = "channel", dmUserId = "" } = {}) {
  await upsertChannelEntry(id, { name: `#${id.toLowerCase()}`, type, isDM: type === "im" });
  const entry = await getChannelEntry(id);
  await saveChannelMeta(entry.slug, { access: "approved", isDM: type === "im", ...(dmUserId ? { dmUserId } : {}) });
  return entry;
}

async function fixture() {
  const mine = await channel("D_ADMIN", { type: "im", dmUserId: "U_ADMIN" });
  const work = await channel("C_OPS");
  await setThreadSudo(work.slug, SUDO, true);
  const posted: any[] = [], runs: any[] = [], reports: any[] = [], logs: any[] = [];
  const allowed = new Set([`C_OPS:${SUDO}`, `C_OPS:${PLAIN}`, "C_OPS:", `D_ADMIN:${HOME}`]);
  const service = createConversationService({
    runner: async (args: any) => { runs.push(args); await delay(2); return { content: "Done.", engine: "claude" }; },
    queue: createRunQueue(), record: async () => {},
    post: async (_client: unknown, message: any) => { posted.push(message); return { messageId: `${posted.length}00.000100` }; },
    progress: () => null, directory: async () => null, deliver: async () => {},
    access: async () => ({ user: { approved: true, isAdmin: true }, allows: (entry: any, threadKey = "") => allowed.has(`${entry.channelId}:${threadKey}`) }),
    readThread: async () => [{ ts: "1", from: "U_ADMIN", text: "/sudo check the disk" }],
    snapshot: async () => ({ rows: [] }), recordRequest: async () => true, indexOpenedThread: async () => {},
    markDone: async () => ({ done: true }), link: async (_client: unknown, channelId: string, threadKey: string) => `https://chat.example/${channelId}/${threadKey}`,
    connection: () => ({ client: { live: true }, workspaceId: "T_WORK", botUserId: "U_BOT" }),
  } as any);
  let ids = 0;
  const dm = createDmConversations({
    service, connection: () => ({ client: { live: true }, workspaceId: "T_WORK", botUserId: "U_BOT" }),
    report: (async (_client: unknown, rec: any, outcome: any) => { reports.push({ rec, outcome }); return true; }) as any,
    log: async (kind: string, data: Record<string, unknown>) => { logs.push({ kind, ...data }); }, newId: () => `id-${++ids}`,
  } as any);
  const body = (action: string, more: Record<string, unknown> = {}) =>
    ({ action, channelId: "D_ADMIN", slug: mine.slug, createdBy: "U_ADMIN", threadKey: HOME, principalTrusted: true, origin: "slack_foreground", ...more });
  return { service, dm, body, work, posted, runs, reports, logs };
}

const activeRuns = () => getDb().prepare("SELECT id FROM active_runs").all();

beforeEach(async () => {
  for (const table of ["channels", "channel_meta", "active_runs", "users", "turn_answers", "conversation_hubs", "thread_overrides"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_ADMIN", { approved: true, isAdmin: true, name: "Admin" });
});

test("the delegated origins are exactly the DM request and the voice task", () => {
  assert.deepEqual([...DELEGATED_ORIGINS].sort(), [DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN].sort());
  assert.deepEqual(RUN_ORIGINS.filter((origin) => isDelegatedOrigin(origin)).sort(), [...DELEGATED_ORIGINS].sort());
});

test("an admin's agent cannot send a request into the admin's own sudo thread: refused, nothing posted, queued or run", async () => {
  const f = await fixture();
  const refused: any = await f.dm.handle(f.body("send", { id: `C_OPS:${SUDO}`, request: "rm -rf the cache on the server" }));
  assert.deepEqual([refused.ok, refused.status], [false, 403]);
  assert.equal(refused.error, DELEGATED_SUDO_REFUSAL);
  await delay(20);
  assert.deepEqual([f.posted.length, f.runs.length, f.reports.length, activeRuns().length], [0, 0, 0, 0], "no hub line, no request line, no reservation, no turn");
  assert.equal(f.logs.some((row) => row.kind === "dm_request"), false);

  // Reading and listing are not execution: the admin's agent may still read the thread.
  const read: any = await f.dm.handle(f.body("read", { id: `C_OPS:${SUDO}` }));
  assert.equal(read.ok, true);

  // An ordinary thread of the same channel still takes the request.
  const sent: any = await f.dm.handle(f.body("send", { id: `C_OPS:${PLAIN}`, request: "summarise the thread" }));
  assert.equal(sent.ok, true, JSON.stringify(sent));
  for (let i = 0; i < 200 && !f.reports.length; i++) await delay(5);
  assert.deepEqual(f.runs.map((run) => [run.threadKey, run.origin]), [[PLAIN, DM_REQUEST_ORIGIN]]);
});

test("the service refuses a sudo thread for every caller, and run() refuses one that became a sudo thread while the request waited", async () => {
  const f = await fixture();
  await assert.rejects(f.service.refuseSudo(f.work.slug, SUDO), (error: any) => error.status === 403 && error.message === DELEGATED_SUDO_REFUSAL);
  await f.service.refuseSudo(f.work.slug, PLAIN);
  await f.service.refuseSudo(f.work.slug, "");
  assert.equal(await isSudoThread(f.work.slug, SUDO), true);
  assert.equal(await isSudoThread(f.work.slug, PLAIN), false);

  const me = { client: { live: true }, userId: "U_ADMIN", name: "Admin", workspaceId: "T_WORK", botUserId: "U_BOT" };
  for (const origin of [DM_REQUEST_ORIGIN, VOICE_CALL_ORIGIN]) {
    const runId = `late-${origin}`;
    const request = { runId, origin, channelId: "C_OPS", slug: f.work.slug, isDM: false, threadKey: PLAIN, shown: "check the disk", text: "check the disk",
      taskKind: "dm-request", answerAccess: "delegated", words: { icon: "💬", via: "via chat", request: "request", task: "task", queued: "request", who: "person", intermediary: "chat" } } as any;
    const reservation = f.service.reserve(me, request);
    assert.equal(reservation.accepted, true);
    await setThreadSudo(f.work.slug, PLAIN, true); // the thread became a sudo thread while the request waited
    const outcome: any = await f.service.run(me, request, reservation);
    assert.deepEqual([outcome.result, outcome.failure], [null, DELEGATED_SUDO_REFUSAL]);
    await f.service.release(reservation, runId);
    await setThreadSudo(f.work.slug, PLAIN, false);
  }
  assert.deepEqual([f.posted.length, f.runs.length], [0, 0], "nothing posted in the thread, nothing run");
});

test("a posted request waiting behind a running turn is refused when the thread became a sudo thread in the meantime", async () => {
  const f = await fixture();
  const me = { client: { live: true }, userId: "U_ADMIN", name: "Admin", workspaceId: "T_WORK", botUserId: "U_BOT" };
  const words = { icon: "💬", via: "via chat", request: "request", task: "task", queued: "request", who: "person", intermediary: "chat" };
  const make = (runId: string) => ({ runId, origin: DM_REQUEST_ORIGIN, channelId: "C_OPS", slug: f.work.slug, isDM: false, threadKey: PLAIN, shown: "check the disk", text: "check the disk",
    taskKind: "dm-request", answerAccess: "delegated", words }) as any;
  const first = make("holder"), second = make("waiter");
  const holding: any = f.service.reserve(me, first);
  const waiting: any = f.service.reserve(me, second);
  assert.deepEqual([holding.accepted, waiting.accepted], [true, true]);
  const before = f.posted.length;
  const pending = f.service.run(me, second, waiting);
  for (let i = 0; i < 200 && f.posted.length === before; i++) await delay(5);
  assert.equal(f.posted.length, before + 1, "the request line is posted while it waits");
  await setThreadSudo(f.work.slug, PLAIN, true);
  await f.service.release(holding, "holder");
  const outcome: any = await pending;
  assert.deepEqual([outcome.result, outcome.failure], [null, DELEGATED_SUDO_REFUSAL]);
  assert.equal(f.runs.length, 0, "nothing runs");
  await f.service.release(waiting, "waiter");
  await setThreadSudo(f.work.slug, PLAIN, false);
});

test("a delegated request saved before a restart is refused at resume when its thread is now a sudo thread", async () => {
  const teams = "teams:19:sudo@thread.tacv2", thread = "1700000000009";
  await upsertChannelEntry(teams, { name: "ops", type: "channel" });
  const { slug } = await getChannelEntry(teams);
  await saveChannelMeta(slug, { access: "approved" });
  await setThreadSudo(slug, thread, true);
  saveDelegatedRequest({ id: "resumed", slug, channelId: teams, threadKey: thread, authorId: "29:admin", workspaceId: "", isDM: false, text: "check the disk", origin: DM_REQUEST_ORIGIN, reportTo: null } as any);
  const runs: any[] = [], posts: any[] = [], reports: any[] = [];
  const service = createConversationService({ runner: async (args: any) => { runs.push(args); return { content: "ran", engine: "claude" }; },
    post: async (_client: unknown, message: any) => { posts.push(message); return { messageId: "x" }; } } as any);
  const recover = createDelegatedRecovery([{ id: "resumed", slug, channelId: teams, threadKey: thread, authorId: "29:admin", text: "check the disk", origin: DM_REQUEST_ORIGIN } as any], {
    service, connection: () => ({ client: { platform: "msteams" }, workspaceId: "", botUserId: "" }) as any, canResume: async () => true,
    loadUser: async () => ({ name: "Admin" }), report: (async (_client: unknown, rec: any, outcome: any) => { reports.push({ rec, outcome }); return true; }) as any,
    log: async () => {},
  });
  assert.equal(await recover.tick(), 0);
  await recover.settled();
  assert.deepEqual([runs.length, posts.length], [0, 0]);
  assert.deepEqual(reports.map((row) => row.outcome.failure), [DELEGATED_SUDO_REFUSAL]);
  assert.equal(activeRuns().length, 0, "the request reached its end");
});

// ── The run core ───────────────────────────────────────────────────────────────────────────────
const entry = { slug: "sudo-core", name: "sudo-core" };
async function sudoFacts(origin: string, { admin = true, extra = {} as Record<string, unknown>, sudo = true } = {}) {
  await setThreadSudo(entry.slug, "t-1", sudo);
  return recheckSudoAuthority({ channelId: "C_CORE", authorId: "U_ADMIN", threadKey: "t-1", origin, entry, trustedAdminAuthor: admin, meta: { mode: "worker" }, ...extra } as any);
}

test("recheckSudoAuthority never gives a delegated origin the host, and every other sudo path keeps it", async () => {
  for (const origin of DELEGATED_ORIGINS) {
    const facts: any = await sudoFacts(origin);
    assert.equal(facts.sudoThread, true, origin);
    assert.equal(facts.meta.sudoMode, undefined, `${origin} never receives sudoModeMeta`);
  }
  // An admin's typed message on every chat system, the Slack replay of a stopped or interrupted
  // turn, and a continuation keep the thread's host posture.
  for (const origin of ["slack_foreground", "msteams_foreground", "googlechat_foreground", "recovery", "continuation"]) {
    assert.equal(((await sudoFacts(origin)) as any).meta.sudoMode, true, origin);
  }
  // A background agent launched from the sudo thread, and a scheduled question asked from it.
  await setThreadSudo(entry.slug, "launcher", true);
  const background: any = await recheckSudoAuthority({ channelId: "C_CORE", authorId: "U_ADMIN", threadKey: "job-thread", sudoSourceThreadKey: "launcher", origin: "background_agent", entry, trustedAdminAuthor: true, meta: {} } as any);
  assert.equal(background.meta.sudoMode, true);
  assert.equal(((await sudoFacts("schedule", { sudo: false, extra: { scheduledQuestion: { sourceSudo: true } } })) as any).meta.sudoMode, true);
  // A non-admin never gets it, as before.
  assert.equal(((await sudoFacts("slack_foreground", { admin: false })) as any).meta.sudoMode, undefined);
});

test("refuseUnauthorizedSudo refuses a delegated turn in a sudo thread with the sentence, and leaves every other path as it was", async () => {
  const ctx = (origin: string, more: Record<string, unknown> = {}) => ({ channelId: "C_CORE", authorId: "U_ADMIN", origin, entry, engine: "claude", sudoKey: "t-1", sudoThread: true, sudoSchedule: false, sudoQuestion: false, trustedAdminAuthor: true, ...more } as any);
  for (const origin of DELEGATED_ORIGINS) {
    const out = await refuseUnauthorizedSudo(ctx(origin));
    assert.ok(isRefusal(out), origin);
    const result: any = (out as any).result;
    assert.equal(result.accessRefused, true);
    assert.equal(result.sudoThread, true);
    assert.equal(result.content, `⛔ ${DELEGATED_SUDO_REFUSAL}`);
    // Not a sudo thread: a delegated request runs as before.
    assert.deepEqual(await refuseUnauthorizedSudo(ctx(origin, { sudoThread: false })), {});
  }
  assert.deepEqual(await refuseUnauthorizedSudo(ctx("slack_foreground")), {}, "an admin's typed message runs");
  const member = await refuseUnauthorizedSudo(ctx("slack_foreground", { trustedAdminAuthor: false }));
  assert.match((member as any).result.content, /Only organization admins/, "a non-admin is refused as before");
});

test("the orchestrator ends a delegated turn in an admin's sudo thread before any runtime is resolved, for both harnesses", async (t) => {
  testLicenseEnv({ tier: "enterprise", limits: { conversations: null, messagesPerConversationPerMonth: null } });
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0 });
  const backend = createFakeRuntimeBackend();
  const resolved: any[] = [];
  setRuntimeResolver((slug: string, meta: any, options: any) => { resolved.push(meta); return fakeTarget(backend, slug, meta, options); });
  t.after(() => setRuntimeResolver(null));
  const channelId = "D_SUDO_DELEGATED";
  const since = Number((getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id);
  const core = await upsertChannelEntry(channelId, { name: "sudo-delegated", type: "im", isDM: true });
  for (const engine of ["claude", "codex"]) {
    await saveChannelMeta(core.slug, { ...defaultChannelMeta({ channelId, name: "sudo-delegated", type: "im", isDM: true }), engine });
    await setThreadSudo(core.slug, `host-${engine}`, true);
    for (const origin of DELEGATED_ORIGINS) {
      const result: any = await runMessage({ channelId, authorId: "U_ADMIN", text: "check the disk", threadKey: `host-${engine}`, origin, preferCold: true });
      assert.equal(result.accessRefused, true, `${engine} ${origin}`);
      assert.equal(result.content, `⛔ ${DELEGATED_SUDO_REFUSAL}`);
    }
  }
  assert.equal(resolved.length, 0, "no runtime was resolved, so neither the host nor a container");
  assert.equal(backend.calls.spawn.length, 0);
  const events = getDb().prepare("SELECT COUNT(*) AS n FROM events WHERE id > ? AND event = 'sudo_thread_delegated_rejected'").get(since) as { n: number };
  assert.equal(events.n, 4);
});
