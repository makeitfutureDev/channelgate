// A message whose turn never started because the conversation's folder could not be prepared (or
// anything else failed before the turn) is answered with one plain sentence in the thread and
// audited as a failed run, on every chat system — never dropped with only a log line
// (gateway/preturn-failure.ts, gateway/turn-setup-failure.ts). The turn's own provisioning stage
// raises the same failure for every unattended origin (schedules, API runs, background agents,
// delegated requests), replay-safe.
//
// The folder failure is made deterministically: the conversation's `.claude` folder is made
// unreadable (mode 000), so preparing the managed skills tree fails with EACCES — the same path the
// live reproduction took with a `.claude` re-linked every few milliseconds (ENOTDIR / EOUTSIDE).
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime();

const { readEvents } = await import("../src/util/logger.js");
const { setUser, getChannelEntry, getChannelMeta, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js") as any;
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { createIngest, ensureConversation } = await import("../src/platforms/ingest.js") as any;
const { makeInbound } = await import("../src/platforms/inbound.js") as any;
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { dispatchIncomingMessage } = await import("../src/gateway/message-flow.ts");
const { turnHasStarted, reportPreTurnFailure } = await import("../src/gateway/preturn-failure.ts");
const { TurnSetupFailure, TURN_FOLDER_FAILED_TEXT, TURN_INTAKE_FAILED_TEXT, asTurnSetupFailure, isFolderFailure } = await import("../src/gateway/turn-setup-failure.ts");
const { provisionChannelFolder } = await import("../src/gateway/run-stages/runtime.ts");
const { runFailureText } = await import("../src/slack/turn/reply-surface.ts");

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const errorsOf = (slug: string) => readEvents({ limit: 500 }).filter((e: any) => e.event === "run_error" && e.slug === slug);

// Make a conversation's managed folder unpreparable until `release()`.
function blockClaudeFolder(workDir: string) {
  const claude = path.join(workDir, ".claude");
  mkdirSync(claude, { recursive: true });
  chmodSync(claude, 0o000);
  return () => chmodSync(claude, 0o755);
}

// No absolute path, no descriptor path, no stack: only the sentence.
function assertPlain(text: string) {
  assert.ok(!/\/proc\/self\/fd/.test(text), `names a descriptor: ${text}`);
  assert.ok(!/\/(?:home|tmp|var)\//.test(text), `names a host path: ${text}`);
  assert.ok(!/\n\s+at /.test(text), `carries a stack: ${text}`);
}

test("the classifier: a filesystem failure (on the error or its cause) is a folder failure; a worded refusal is not", () => {
  const wrapped = new Error('Could not synchronize skill "x": ENOTDIR: not a directory', { cause: Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" }) });
  assert.equal(isFolderFailure(wrapped), true);
  assert.equal(isFolderFailure(Object.assign(new Error("refusing"), { code: "EOUTSIDE" })), true);
  assert.equal(isFolderFailure(Object.assign(new Error("linked setup"), { code: "workspace_selection_conflict" })), false);
  assert.equal(isFolderFailure(Object.assign(new Error("archived"), { code: "channel_archived" })), false);
  assert.equal(isFolderFailure(new Error("no code")), false);
  const warned: string[] = [];
  const setup = asTurnSetupFailure(wrapped, "cg-slug", { warn: (line: string) => warned.push(line) });
  assert.ok(setup instanceof TurnSetupFailure);
  assert.equal((setup as InstanceType<typeof TurnSetupFailure>).message, TURN_FOLDER_FAILED_TEXT);
  assert.equal((setup as any).details.replaySafe, true, "nothing ran: a schedule is not disabled as effects-unknown");
  assert.equal((setup as any).cause, wrapped, "the raw failure stays on the error for the operator");
  assert.match(warned[0], /cg-slug: the conversation's folder could not be prepared/);
  const refusal = Object.assign(new Error("linked"), { code: "workspace_selection_conflict" });
  assert.equal(asTurnSetupFailure(refusal, "cg-slug", { warn: () => {} }), refusal, "a worded refusal keeps its own words");
  assert.equal(runFailureText(setup as any), `⚠️ ${TURN_FOLDER_FAILED_TEXT}`, "Slack's failed-run line is the sentence alone");
});

test("the turn's own provisioning stage raises the replay-safe setup failure every unattended origin records", async () => {
  const channelId = "C_PRETURN_STAGE";
  const entry = await upsertChannelEntry(channelId, { name: "preturn-stage", type: "channel", isDM: false });
  const meta = { ...defaultChannelMeta({ channelId, name: entry.name, type: "channel", isDM: false }) };
  await saveChannelMeta(entry.slug, meta);
  const release = blockClaudeFolder(effectiveWorkDir(entry.slug, meta));
  const warn = console.warn;
  console.warn = () => {};
  try {
    await assert.rejects(provisionChannelFolder({ entry, provisionMeta: meta, meta, target: null, onEvent: null, signal: null } as any), (error: any) => {
      assert.ok(error instanceof TurnSetupFailure);
      assert.equal(error.message, TURN_FOLDER_FAILED_TEXT);
      assert.equal(error.details.replaySafe, true);
      const cause = (error as any).cause;
      assert.equal(cause?.code ?? cause?.cause?.code, "EACCES");
      return true;
    });
  } finally { console.warn = warn; release(); }
});

test("Google Chat / Teams intake: a folder that cannot be prepared is said once, audited, and the durable row is not retried", async () => {
  await setUser("pre@example.com", { name: "Pre Turn", approved: true });
  const posted: any[] = [];
  let runs = 0;
  const connector = {
    platform: "googlechat",
    async post(payload: any) { posted.push(payload); return { messageId: `m${posted.length}` }; },
    async edit() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  const ingest = createIngest({ connector, run: async () => { runs += 1; return { content: "x" }; }, log: quiet });
  const message = makeInbound({ platform: "googlechat", conversationId: "spaces/PRETURN", conversationName: "Pre", kind: "channel",
    userId: "pre@example.com", userName: "Pre Turn", text: "status please", mentionsBot: true, threadKey: "spaces/PRETURN/threads/T1" });
  const { entry, meta } = await ensureConversation(message);
  const release = blockClaudeFolder(effectiveWorkDir(entry.slug, meta));
  try {
    // Resolving (not throwing) is what closes the durable inbox row: no re-run, no "interrupted" notice.
    assert.deepEqual(await ingest(message), { skipped: "setup-failed" });
  } finally { release(); }
  assert.equal(runs, 0, "a provisioning failure never becomes a turn that runs anyway");
  assert.equal(posted.length, 1, "exactly one sentence");
  assert.equal(posted[0].text, `⚠️ ${TURN_FOLDER_FAILED_TEXT}`);
  assert.equal(posted[0].threadKey, "spaces/PRETURN/threads/T1", "in the thread the person wrote in");
  assertPlain(posted[0].text);
  const [audit] = errorsOf(entry.slug);
  assert.ok(audit, "audited as a failed run");
  assert.equal(audit.error, TURN_FOLDER_FAILED_TEXT);
  assert.equal(audit.setupFailure, "folder");
  assert.equal(audit.platform, "googlechat");
});

test("intake: a person the conversation would refuse is told nothing about its state", async () => {
  const posted: any[] = [];
  const connector = { platform: "googlechat", async post(payload: any) { posted.push(payload); return { messageId: "m" }; } };
  const ingest = createIngest({ connector, run: async () => assert.fail("never runs"), log: quiet });
  const message = makeInbound({ platform: "googlechat", conversationId: "spaces/PRETURN_DENY", conversationName: "Deny", kind: "channel",
    userId: "stranger@example.com", userName: "Stranger", text: "hello", mentionsBot: true });
  const { entry, meta } = await ensureConversation(message);
  const release = blockClaudeFolder(effectiveWorkDir(entry.slug, meta));
  try {
    assert.deepEqual(await ingest(message), { skipped: "setup-failed" });
  } finally { release(); }
  assert.equal(posted.length, 0);
  assert.equal(errorsOf(entry.slug).length, 0);
});

test("Slack intake: the registration-time folder failure gets one plain sentence in the thread instead of only a handler error", async () => {
  const USER = "U_PRETURN";
  await setUser(USER, { name: "Pre Turn", approved: true });
  const channelId = "C_PRETURN_SLACK";
  const messages: any[] = [];
  const client = {
    chat: { postMessage: async (m: any) => { messages.push(m); return { ok: true, ts: "bot.1" }; }, update: async () => ({ ok: true }) },
    apiCall: async () => ({ ok: true }),
    users: { info: async ({ user }: any) => ({ user: { id: user, real_name: "Pre Turn" } }), list: async () => ({ members: [] }) },
    conversations: { info: async () => ({ channel: { id: channelId, name: "preturn-slack", is_channel: true, is_private: false, is_member: true } }),
      replies: async () => ({ messages: [] }), history: async () => ({ messages: [] }), members: async () => ({ members: [USER], response_metadata: {} }) },
  };
  const BOT = "BPRETURN";
  const say = (ts: string) => processMessageEvent({ type: "message", channel: channelId, channel_type: "channel", user: USER, text: `<@${BOT}> hello`, ts, thread_ts: ts }, client, { botUserId: BOT });
  // The first message registers the channel (and may run); only the failing one is under test.
  await say("2001.001");
  const entry = await getChannelEntry(channelId);
  const meta = await getChannelMeta(entry.slug);
  const before = messages.length;
  const spawned = runtime.calls.spawn.length;
  const release = blockClaudeFolder(effectiveWorkDir(entry.slug, meta));
  const error = console.error;
  const warn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    await say("2001.002");
  } finally { console.error = error; console.warn = warn; release(); }
  const said = messages.slice(before);
  assert.equal(said.length, 1, "exactly one message");
  assert.equal(said[0].text, `⚠️ ${TURN_FOLDER_FAILED_TEXT}`);
  assert.equal(said[0].thread_ts, "2001.002");
  assertPlain(said[0].text);
  assert.equal(runtime.calls.spawn.length, spawned, "no engine starts");
  const audits = errorsOf(entry.slug).filter((e: any) => e.setupFailure === "folder");
  assert.equal(audits.length, 1);
  assert.equal(audits[0].platform, "slack");
});

test("a failure that escaped a turn the lifecycle already owned is never reported a second time", async () => {
  await setUser("U_PRETURN_STARTED", { name: "Started", approved: true });
  const boom = new Error("delivery the durable inbox owns");
  await assert.rejects(dispatchIncomingMessage({
    actorId: "U_PRETURN_STARTED", isDM: true, meta: { isDM: true, dmUserId: "U_PRETURN_STARTED" }, slug: "cg-preturn-started", threadKey: "1",
    denied: async () => assert.fail("the author is admitted"),
    admitted: async (_identity: unknown, processTurn: any) => processTurn({
      facts: { channelId: "D_PRETURN", authorId: "U_PRETURN_STARTED", slug: "cg-preturn-started", sessionKey: "1", taskKind: "interactive" },
      withQueue: async () => { throw boom; },
      run: async () => ({}),
      surface: () => ({}),
    }),
  }), (error: unknown) => error === boom);
  assert.equal(turnHasStarted(boom), true);
  let said = 0;
  assert.equal(await reportPreTurnFailure({ error: boom, channelId: "D_PRETURN", authorId: "U_PRETURN_STARTED", isDM: true, platform: "test", say: async () => { said += 1; }, log: quiet }), false);
  assert.equal(said, 0);
  // A failure in the stage before the queue (Slack's attachment download) is not marked: it is reported.
  const early = new Error("download step");
  await assert.rejects(dispatchIncomingMessage({
    actorId: "U_PRETURN_STARTED", isDM: true, meta: { isDM: true, dmUserId: "U_PRETURN_STARTED" }, slug: "cg-preturn-started", threadKey: "2",
    denied: async () => assert.fail("the author is admitted"),
    admitted: async (_identity: unknown, processTurn: any) => processTurn({
      facts: { channelId: "D_PRETURN", authorId: "U_PRETURN_STARTED", slug: "cg-preturn-started", sessionKey: "2", taskKind: "interactive" },
      prepareForQueue: async () => { throw early; },
      withQueue: async () => assert.fail("never queued"),
      run: async () => ({}),
      surface: () => ({}),
    }),
  }), (error: unknown) => error === early);
  assert.equal(turnHasStarted(early), false);
});

test("anything else that fails before the turn is said in the intake's own sentence", async () => {
  await setUser("pre2@example.com", { name: "Pre Two", approved: true });
  const posted: any[] = [];
  const connector = { platform: "googlechat", async post(payload: any) { posted.push(payload); return { messageId: "m" }; },
    async recordUser() { throw new Error("directory lookup exploded at /home/someone/.secret"); } };
  const ingest = createIngest({ connector, run: async () => assert.fail("never runs"), log: quiet });
  const message = makeInbound({ platform: "googlechat", conversationId: "spaces/PRETURN_OTHER", conversationName: "Other", kind: "channel",
    userId: "pre2@example.com", userName: "Pre Two", text: "hello", mentionsBot: true });
  assert.deepEqual(await ingest(message), { skipped: "setup-failed" });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, `⚠️ ${TURN_INTAKE_FAILED_TEXT}`);
  assertPlain(posted[0].text);
  const entry = await getChannelEntry("gchat:spaces/PRETURN_OTHER");
  assert.equal(errorsOf(entry.slug)[0]?.setupFailure, "intake");
});

test("an archived conversation's refusal is not a setup failure: it is left to the intake as before", async () => {
  const said: string[] = [];
  const archived = Object.assign(new Error("This channel is archived because the bot was removed. Re-invite the bot to resume configuration updates."), { code: "channel_archived", status: 409 });
  const handled = await reportPreTurnFailure({ error: archived, channelId: "gchat:spaces/PRETURN_OTHER", authorId: "pre2@example.com", isDM: false,
    platform: "googlechat", say: async (text: string) => { said.push(text); }, log: quiet });
  assert.equal(handled, false);
  assert.deepEqual(said, []);
});
