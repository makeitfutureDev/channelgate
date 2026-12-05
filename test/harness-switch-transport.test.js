// "Ask before switching harness" through the REAL transports: the durable inbox each message
// arrives on, the shared ingest and the surface's controls. What this file proves is what the card
// re-runs and how: an accepted click re-accepts the transport's own payload as a new durable event,
// so the re-run downloads its attachments again, and a restart under it is announced like any
// interrupted turn. The Teams cases drive the real orchestrator (run.js) against the stub CLIs, so
// the policy the turn passes is checked beside an unpinned and a pinned thread.
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureTestEnv } from "./helpers.js";

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { startTeams } = await import("../src/platforms/msteams/transport.js");
const { activityFingerprint } = await import("../src/platforms/msteams/verify.js");
const { createTeamsControls } = await import("../src/platforms/msteams/controls.js");
const { RECOVERY_RETRY_ACTION } = await import("../src/platforms/msteams/recovery-controls.js");
const { startGoogleChat } = await import("../src/platforms/googlechat/transport.js");
const { createGoogleChatControls } = await import("../src/platforms/googlechat/controls.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { getDb, toJson } = await import("../src/db/index.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { getThreadEngine, setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { harnessOf } = await import("../src/engines/registry.js");
const { HARNESS_SWITCH_ACTION, HARNESS_RETRY_ACTION } = await import("../src/platforms/harness-switch-choice.ts");

const SERVICE = "https://smba.trafficmanager.net/emea/";
const log = { error() {}, warn() {}, info() {}, log() {} };
const ask = () => saveSettings({ engine: "claude", engineFallback: true, engineFallbackMode: "ask", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
test.afterEach(() => saveSettings({ engineFallbackMode: "auto" }));
await setUser("29:hs-author", { name: "Author", approved: true });

async function until(predicate, what) {
  for (let count = 0; count < 1500; count++) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(`never reached: ${what}`);
}
const rows = namespace => getDb().prepare("SELECT event_id, status, data FROM inbound_events WHERE namespace = ? ORDER BY rowid").all(namespace);

// ── Teams ─────────────────────────────────────────────────────────────────────────────────────
function teamsSurface() {
  const posted = [], cards = [], updated = [], edited = [];
  const connector = { platform: "msteams", botId: "", api: { sendActivity: async () => ({}) },
    async post(payload) { posted.push(payload); return { messageId: `p${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); return { messageId: `c${cards.length}`, conversationId: payload.conversationId }; },
    async updateCard(payload) { updated.push(payload); },
    async edit(payload) { edited.push(payload); },
    async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  return { connector, posted, cards, updated, edited, texts: () => [...posted, ...edited, ...updated].map(payload => String(payload.text || "")) };
}
const teamsActivity = (appId, native, text, overrides = {}) => ({ type: "message", id: randomUUID(), timestamp: new Date().toISOString(), text,
  conversation: { id: native, conversationType: "personal" }, from: { id: "29:hs-author", name: "Author" },
  recipient: { id: `28:${appId}` }, serviceUrl: SERVICE, ...overrides });
const teamsClick = (appId, native, data, actor = "29:hs-author") => ({ type: "invoke", name: "adaptiveCard/action", id: randomUUID(),
  replyToId: "c1", from: { id: actor }, recipient: { id: `28:${appId}` }, conversation: { id: native, conversationType: "personal" },
  serviceUrl: SERVICE, value: { action: { type: "Action.Execute", verb: data.cgAction, data } } });
const cardText = result => result.body.value.body.map(item => item.text).join(" ");
// A personal chat whose folder is ready, on Claude with Codex as the other harness.
async function teamsChat() {
  const native = `19:hs${randomUUID().replace(/-/g, "")}@unq.gbl.spaces`;
  const entry = await upsertChannelEntry(`teams:${native}`, { name: `hs-${native.slice(5, 13)}`, type: "im", isDM: true, platform: "msteams" });
  await saveChannelMeta(entry.slug, { channelId: `teams:${native}`, name: entry.name, type: "im", isDM: true, platform: "msteams", dmUserId: "29:hs-author",
    template: "custom", engine: "claude", cleanMode: true, allowNetwork: false });
  return { native, entry };
}
// The real transport over the real ingest and orchestrator; `seen` is what each run was handed.
async function teamsGateway(t, appId, surface, body) {
  surface.connector.botId = `28:${appId}`;
  const controls = createTeamsControls({ connector: surface.connector, authorize: async () => assert.fail("no workspace access"), log });
  const seen = [];
  const ingest = createIngest({ connector: surface.connector, log, queueMemoryReview: () => {}, onCommand: controls.onCommand,
    controls: controls.conversation, queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch,
    run: async args => { seen.push(args); return runMessage({ ...args, preferCold: true }); } });
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'queued', ?, '', ?)")
    .run(`msteams-bot:${appId}`, activityFingerprint(body), JSON.stringify([`teams:${body.conversation.id}`, `teams:${body.conversation.id}`]), Date.now(),
      toJson({ activity: body, serviceUrl: SERVICE }));
  const transport = await startTeams({ appId, onMessage: (message, context) => ingest(message, context), onInvoke: controls.onInvoke, log,
    deps: { auth: { token: async () => "test-token" }, api: {}, jwks: { get: async () => ({}) }, connector: surface.connector } });
  t.after(() => transport.stop());
  return { controls, seen };
}

test("Teams: Switch re-runs the waiting message through the durable inbox, attachment included", async t => {
  ask();
  resetEngineCooldowns();
  const appId = randomUUID(), { native, entry } = await teamsChat(), surface = teamsSurface();
  // Teams hands a personal chat's upload to the bot as a pre-authenticated download URL.
  const fileUrl = "https://contoso.sharepoint.com/personal/author/plan.txt?tempauth=1";
  const realFetch = globalThis.fetch;
  let downloads = 0;
  globalThis.fetch = async (url, init) => String(url) === fileUrl ? (downloads += 1, new Response("the plan, line one\n")) : realFetch(url, init);
  t.after(() => { globalThis.fetch = realFetch; });
  const body = teamsActivity(appId, native, "CLAUDE_STUB_LIMIT_ANSWER read this file", {
    attachments: [{ contentType: "application/vnd.microsoft.teams.file.download.info", name: "plan.txt", content: { downloadUrl: fileUrl, fileType: "txt" } }] });
  const { controls, seen } = await teamsGateway(t, appId, surface, body);

  await until(() => surface.cards.length === 1, "the choice card");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].fallbackPolicy, "ask", "the turn hands the switch of harness back to the person");
  assert.equal(seen[0].attachments.length, 1);
  assert.match(surface.cards[0].text, /Claude hit its usage limit\. Nothing ran for your message\. Switch this thread to Codex, or try Claude again\?/);
  await until(() => rows(`msteams-bot:${appId}`)[0].status === "done", "the asked turn's row to finish");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seen.length, 1, "nothing runs until someone clicks");

  const data = surface.cards[0].card.actions.find(action => action.verb === HARNESS_SWITCH_ACTION).data;
  assert.match(cardText(await controls.onInvoke(teamsClick(appId, native, data, "29:someone-else"))), /belongs to the person who sent that message/);
  assert.match(cardText(await controls.onInvoke(teamsClick(appId, native, data))), /Switching this thread to Codex/);
  const rerun = rows(`msteams-bot:${appId}`).find(row => row.event_id === `harness:${data.h}`);
  assert.ok(rerun, "the re-run is a durable inbox event of its own, named after the choice");
  assert.match(cardText(await controls.onInvoke(teamsClick(appId, native, data))), /already been used, stopped, or expired/);

  await until(() => seen.length === 2 && rows(`msteams-bot:${appId}`).every(row => row.status === "done"), "the re-run to finish");
  assert.equal(seen[1].text.includes("read this file"), true);
  assert.equal(seen[1].authorId, "29:hs-author");
  assert.equal(seen[1].attachments.length, 1, "the file is downloaded again for the re-run");
  assert.equal(downloads, 2);
  assert.equal(readFileSync(seen[1].attachments[0], "utf8"), "the plan, line one\n");
  assert.notEqual(seen[1].attachments[0], seen[0].attachments[0], "each intake keeps its own copy");
  assert.equal(harnessOf(await getThreadEngine(entry.slug, `teams:${native}`)), "codex", "the thread continues on the other harness");
  assert.ok(!surface.texts().some(text => /Couldn't read/.test(text)), "no file is reported as unreadable");
  assert.ok(surface.texts().some(text => text && !/usage limit|Switching|Waiting/.test(text)), "the other harness answered in the thread");
  assert.equal(rows(`msteams-bot:${appId}`).length, 2, "one message, one re-run");
});

test("Teams: a thread pinned by hand is not asked about — its own failure is shown", async t => {
  ask();
  resetEngineCooldowns();
  const appId = randomUUID(), { native, entry } = await teamsChat(), surface = teamsSurface();
  await setThreadEngine(entry.slug, `teams:${native}`, "claude");
  const { seen } = await teamsGateway(t, appId, surface, teamsActivity(appId, native, "CLAUDE_STUB_LIMIT_ANSWER summarise"));
  await until(() => rows(`msteams-bot:${appId}`)[0].status === "done", "the pinned turn to end");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].fallbackPolicy, "ask", "the policy is passed; the pin is the run's own rule");
  assert.equal(surface.cards.length, 0, "a pinned harness is never offered for trade");
  assert.ok(surface.texts().some(text => /usage limit/i.test(text)), "the harness's own error is shown");
  assert.equal(await getThreadEngine(entry.slug, `teams:${native}`), "claude");
});

test("Teams: a restart under the re-run is announced, and Run again keeps the chosen harness", async t => {
  const appId = randomUUID(), native = `19:hs${randomUUID().replace(/-/g, "")}@unq.gbl.spaces`, choiceId = randomUUID();
  const body = teamsActivity(appId, native, "rebuild the report");
  // What the previous process left: the accepted choice's own event, running.
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'running', ?, 'previous-process', ?)")
    .run(`msteams-bot:${appId}`, `harness:${choiceId}`, JSON.stringify([`teams:${native}`, `teams:${native}`]), Date.now(),
      toJson({ activity: body, serviceUrl: SERVICE, harnessRun: { id: choiceId, choice: { engine: "codex", switch: true } }, working: { conversationId: native, messageId: "working-1" } }));
  const surface = teamsSurface(), delivered = [];
  surface.connector.botId = `28:${appId}`;
  const controls = createTeamsControls({ connector: surface.connector, authorize: async () => assert.fail("no workspace access"), log });
  const transport = await startTeams({ appId, onMessage: async (message, context) => { delivered.push({ message, context }); }, onInvoke: controls.onInvoke, log,
    deps: { auth: { token: async () => "test-token" }, api: {}, jwks: { get: async () => ({}) }, connector: surface.connector } });
  t.after(() => transport.stop());
  await until(() => surface.updated.length === 1, "the interruption notice");
  assert.equal(delivered.length, 0, "an interrupted re-run is never replayed by itself");
  assert.equal(surface.updated[0].messageId, "working-1");
  assert.match(surface.updated[0].text, /interrupted before its outcome could be confirmed/);
  const retry = surface.updated[0].card.actions[0];
  assert.equal(retry.data.cgAction, RECOVERY_RETRY_ACTION);
  assert.match(cardText(await controls.onInvoke(teamsClick(appId, native, retry.data))), /Running the interrupted request again/);
  await until(() => delivered.length === 1, "the replayed re-run");
  assert.equal(delivered[0].message.text, "rebuild the report");
  assert.deepEqual(delivered[0].context.harnessChoice, { engine: "codex", switch: true });
  assert.deepEqual(delivered[0].context.replay, { lane: "bot", payload: { activity: body, serviceUrl: SERVICE } }, "a second failure can be asked about again");
});

// ── Google Chat ───────────────────────────────────────────────────────────────────────────────
const BOT = { name: "users/hsbot", type: "BOT" };
const ana = { email: "ana@hs-transport.example", name: "users/7101" };
await setUser(ana.email, { name: "Ana", approved: true, googleChatUserName: ana.name });
const buttonsOf = card => card.sections.flatMap(section => section.widgets).flatMap(widget => widget.buttonList?.buttons || []);

test("Google Chat: Try again re-accepts the original event, and a restart under it is announced", async t => {
  ask();
  const space = `spaces/HT${randomUUID().replace(/-/g, "").slice(0, 12)}`, thread = `${space}/threads/work`;
  const SPACE = { name: space, displayName: "Harness transport", spaceType: "SPACE" };
  const posted = [], cards = [], updated = [], edited = [], seen = [];
  const connector = { platform: "googlechat", capabilities: { ...googleChatAdapter.capabilities, buttons: true }, botUserId: BOT.name, api: {},
    async post(payload) { posted.push(payload); return { conversationId: space, messageId: `${space}/messages/post-${posted.length}`, threadKey: payload.threadKey || "" }; },
    async postCard(payload) { cards.push(payload); return { conversationId: space, messageId: `${space}/messages/card-${cards.length}`, threadKey: payload.threadKey || "" }; },
    async updateCard(payload) { updated.push(payload); },
    async edit(payload) { edited.push(payload); },
    async remove() {},
    async directory() { return { map: new Map(), maxWords: 1 }; },
  };
  let limited = true, release = null;
  const run = async args => {
    seen.push(args);
    if (limited) throw Object.assign(new Error("Claude usage limit reached"), {
      details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } } });
    if (seen.length === 2) await new Promise(resolve => { release = resolve; });
    return { content: `answer to ${args.text}`, engine: "claude" };
  };
  const controls = createGoogleChatControls({ connector, authorize: async () => assert.fail("no workspace access"), log });
  const ingest = createIngest({ connector, run, log, queueMemoryReview: () => {}, onCommand: controls.onCommand, controls: controls.conversation,
    queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch });
  const subscription = `projects/cg-test/subscriptions/hs-${randomUUID().slice(0, 8)}`;
  const start = () => startGoogleChat({ subscription, capabilities: connector.capabilities, onMessage: (message, context) => ingest(message, context), onCard: controls.onCard, log,
    deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
  let transport = await start();
  t.after(async () => { release?.(); await transport.stop(); });
  const namespace = () => getDb().prepare("SELECT DISTINCT namespace FROM inbound_events WHERE event_id = ?").get(message)?.namespace;

  const message = `${space}/messages/${randomUUID().slice(0, 8)}`;
  await transport.onEvent({ chat: { messagePayload: { space: SPACE, message: { name: message, text: "@Bot summarise the plan", argumentText: " summarise the plan",
    sender: { name: ana.name, email: ana.email, displayName: ana.email, type: "HUMAN" }, thread: { name: thread },
    annotations: [{ type: "USER_MENTION", userMention: { user: BOT } }] } } } });
  await until(() => cards.length === 1, "the choice card");
  assert.equal(seen[0].fallbackPolicy, "ask");
  const retry = buttonsOf(cards[0].card).find(button => button.onClick.action.parameters.some(({ value }) => value === HARNESS_RETRY_ACTION));
  limited = false;
  await transport.onEvent({ chat: { user: { name: ana.name, email: ana.email, type: "HUMAN" }, buttonClickedPayload: {
    space: SPACE, message: { name: `${space}/messages/card-1`, thread: { name: thread }, sender: BOT }, action: retry.onClick.action } } }, {}, { messageId: `click-${randomUUID()}` });
  await until(() => seen.length === 2, "the re-run to start");
  assert.match(updated[0].text, /Trying Claude again/);
  assert.equal(seen[1].text, "summarise the plan");
  assert.equal(seen[1].authorId, ana.email);
  const rerun = rows(namespace()).find(row => row.event_id.startsWith("harness:"));
  assert.equal(rerun.status, "running", "the re-run is a durable inbox event of its own");
  assert.deepEqual(JSON.parse(rerun.data).harnessRun.choice, { engine: "claude", switch: false });
  assert.equal(JSON.parse(rerun.data).event.message.name, message, "it carries the original event, not a stored copy of the message");

  release();
  await until(() => rows(namespace()).every(row => row.status === "done"), "the re-run to finish");
  assert.ok(edited.some(payload => /answer to summarise the plan/.test(payload.text || "")));

  // The daemon restarts while such a re-run is in flight: the next process finds its row running
  // under an owner that is gone, and says so in the thread instead of leaving "Trying again…".
  await transport.stop();
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'running', ?, 'previous-process', ?)")
    .run(namespace(), `harness:${randomUUID()}`, JSON.stringify([`gchat:${space}`, thread]), Date.now(), rerun.data);
  const before = posted.length;
  transport = await start();
  await until(() => posted.slice(before).some(payload => /interrupted before its outcome could be confirmed/.test(payload.text || "")), "the interruption notice");
  assert.equal(posted.at(-1).threadKey, thread);
  assert.equal(seen.length, 2, "it is not run again automatically");
});

test("Google Chat: the answered choice is accepted once, and never from a reaction or a fork", async t => {
  const space = `spaces/HT${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const connector = { platform: "googlechat", capabilities: googleChatAdapter.capabilities, botUserId: BOT.name, api: {},
    async post() { return { conversationId: space, messageId: `${space}/messages/p` }; } };
  const transport = await startGoogleChat({ subscription: `projects/cg-test/subscriptions/hs-${randomUUID().slice(0, 8)}`, capabilities: connector.capabilities,
    onMessage: async () => {}, log, deps: { auth: { token: async () => "t" }, api: {}, connector, puller: { start() {}, async stop() {} } } });
  t.after(() => transport.stop());
  const event = { type: "message", space: { name: space, spaceType: "SPACE" }, message: { name: `${space}/messages/m1`, text: "hello", thread: { name: `${space}/threads/t` },
    sender: { name: ana.name, email: ana.email, type: "HUMAN" } } };
  const choice = { engine: "codex", switch: true }, choiceId = randomUUID();
  assert.deepEqual(connector.rerunTurn({ choiceId, replay: { payload: { event, botId: BOT.name } }, choice }), { accepted: true });
  assert.deepEqual(connector.rerunTurn({ choiceId, replay: { payload: { event, botId: BOT.name } }, choice }), { duplicate: true });
  assert.throws(() => connector.rerunTurn({ choiceId: randomUUID(), replay: { payload: { event: { ...event, type: "reaction" } } }, choice }), /can no longer be run again/);
  assert.throws(() => connector.rerunTurn({ choiceId: randomUUID(), replay: { payload: { event: { ...event, fork: { id: "f" } } } }, choice }), /can no longer be run again/);
  assert.throws(() => connector.rerunTurn({ choiceId: randomUUID(), replay: null, choice }), /can no longer be run again/);
});
