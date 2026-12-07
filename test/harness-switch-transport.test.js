// "Ask before switching harness" through the REAL transports: the durable inbox each message
// arrives on, the shared ingest and the surface's controls. What this file proves is what the card
// re-runs and how: an accepted click re-accepts the transport's own payload as a new durable event,
// so the re-run downloads its attachments again, and a restart under it follows the restart rule
// of any turn (re-run once with the chosen harness, reported the second time). A turn that ended
// on the card is finished: a restart re-runs nothing and the card still answers. The first Teams
// cases drive the real orchestrator (run.js) against the stub CLIs, so the policy the turn passes
// is checked beside an unpinned and a pinned thread.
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
  const rerun = rows(`msteams-bot:${appId}`).find(row => row.event_id === `harness:${data.r}`);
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

// The real transport over the real ingest with a scripted engine; restartable under one app id.
const limitReached = () => Object.assign(new Error("Claude usage limit reached"), {
  details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } } });
async function teamsOverIngest(appId, surface, run, held = null) {
  surface.connector.botId = `28:${appId}`;
  const controls = createTeamsControls({ connector: surface.connector, authorize: async () => assert.fail("no workspace access"), log });
  const ingest = createIngest({ connector: surface.connector, log, run, queueMemoryReview: () => {}, onCommand: controls.onCommand,
    controls: controls.conversation, queueNotice: controls.queueNotice, harnessSwitch: controls.harnessSwitch });
  const transport = await startTeams({ appId, onMessage: async (message, context) => { await held; return ingest(message, context); }, onInvoke: controls.onInvoke, log,
    deps: { auth: { token: async () => "test-token" }, api: {}, jwks: { get: async () => ({}) }, connector: surface.connector } });
  return { controls, transport };
}
const seedTeams = (appId, native, eventId, status, data) => getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, ?, ?, ?, ?)")
  .run(`msteams-bot:${appId}`, eventId, JSON.stringify([`teams:${native}`, `teams:${native}`]), status, Date.now(), status === "running" ? "previous-process" : "", toJson(data));
const RERUN_NOTICE = /interrupted by a gateway restart while working on your last message — picking it back up now/;
const GAVE_UP_NOTICE = /interrupted repeatedly while working on your last message and have stopped retrying/;

test("Teams: a restart under a running harness-choice re-run re-runs it once on the chosen harness, then reports it with Run again", async t => {
  ask();
  const appId = randomUUID(), { native, entry } = await teamsChat(), choiceId = randomUUID(), key = `teams:${native}`;
  const body = teamsActivity(appId, native, "claude rebuild the report");
  const seen = [];
  const run = async args => { seen.push({ ...args, harness: harnessOf(await getThreadEngine(entry.slug, key)) }); return { content: `answer ${seen.length}`, engine: "codex" }; };
  // What a killed daemon left: the accepted Switch's own event, its turn started (the interrupted
  // run had already moved the thread to the chosen harness), its working message on the row.
  await setThreadEngine(entry.slug, key, "codex");
  const harnessRun = { id: choiceId, choice: { engine: "codex", switch: true } };
  const killed = extra => ({ activity: body, serviceUrl: SERVICE, harnessRun, inboxTurn: 1, ...extra });
  seedTeams(appId, native, `harness:${choiceId}`, "running", killed({ working: { conversationId: native, messageId: "working-1" } }));
  const row = () => rows(`msteams-bot:${appId}`).find(item => item.event_id === `harness:${choiceId}`);

  const first = teamsSurface();
  const one = await teamsOverIngest(appId, first, run);
  await until(() => row().status === "done", "the one re-run to finish");
  await one.transport.stop();
  assert.equal(seen.length, 1, "the interrupted re-run runs again by itself, once");
  assert.equal(seen[0].text, "claude rebuild the report", "the message that failed, never read as a `claude` directive");
  assert.equal(seen[0].authorId, "29:hs-author");
  assert.equal(seen[0].harness, "codex", "on the harness the person chose");
  assert.equal(first.edited[0].messageId, "working-1", "the working message the dead process left becomes the notice");
  assert.match(first.edited[0].text, RERUN_NOTICE);
  assert.equal(first.cards.length, 0, "no Run again card and no new choice card");
  assert.ok(first.texts().some(text => /answer 1/.test(text)), "its answer is delivered");

  // The daemon dies again during that re-run: the bound is spent, so nothing runs by itself.
  getDb().prepare("UPDATE inbound_events SET status = 'running', owner = 'previous-process', data = ? WHERE namespace = ? AND event_id = ?")
    .run(toJson(killed({ inboxRerun: "used" })), `msteams-bot:${appId}`, `harness:${choiceId}`);
  const second = teamsSurface();
  const two = await teamsOverIngest(appId, second, run);
  t.after(() => two.transport.stop());
  await until(() => second.cards.length === 1, "the 'interrupted repeatedly' notice");
  assert.equal(seen.length, 1, "never a second automatic re-run");
  assert.match(second.cards[0].text, GAVE_UP_NOTICE);
  const retry = second.cards[0].card.actions[0];
  assert.equal(retry.data.cgAction, RECOVERY_RETRY_ACTION);
  // Run again is the person's own choice, and still carries the harness they picked on the card.
  await setThreadEngine(entry.slug, key, "claude");
  assert.match(cardText(await two.controls.onInvoke(teamsClick(appId, native, retry.data))), /Running the interrupted request again/);
  await until(() => seen.length === 2 && rows(`msteams-bot:${appId}`).every(item => item.status === "done"), "the person's Run again");
  assert.equal(seen[1].text, "claude rebuild the report");
  assert.equal(seen[1].harness, "codex", "Run again switches the thread to the chosen harness as the first click did");
});

test("Teams: the one re-run after a restart keeps a harness selection made since the switch", async t => {
  ask();
  const appId = randomUUID(), { native, entry } = await teamsChat(), choiceId = randomUUID(), key = `teams:${native}`;
  const seen = [];
  const run = async args => { seen.push(harnessOf(await getThreadEngine(entry.slug, key))); return { content: "answer", engine: "claude" }; };
  // The interrupted run switched the thread to Codex; the person then put it back on Claude.
  await setThreadEngine(entry.slug, key, "claude");
  seedTeams(appId, native, `harness:${choiceId}`, "running", { activity: teamsActivity(appId, native, "rebuild the report"), serviceUrl: SERVICE,
    harnessRun: { id: choiceId, choice: { engine: "codex", switch: true } }, inboxTurn: 1 });
  const surface = teamsSurface();
  const { transport } = await teamsOverIngest(appId, surface, run);
  t.after(() => transport.stop());
  await until(() => rows(`msteams-bot:${appId}`)[0].status === "done", "the re-run to finish");
  assert.deepEqual(seen, ["claude"], "the re-run does not switch the thread a second time");
  assert.ok(surface.posted.some(payload => RERUN_NOTICE.test(payload.text || "")), "with no remembered working message the notice is posted");
});

test("Teams: a turn that ended on the choice card is finished — a restart re-runs nothing and the card still answers", async t => {
  ask();
  const appId = randomUUID(), { native, entry } = await teamsChat(), key = `teams:${native}`;
  const body = teamsActivity(appId, native, "summarise the plan"), eventId = activityFingerprint(body);
  const seen = [];
  let limited = true;
  const run = async args => { seen.push(args); if (limited) throw limitReached(); return { content: `answer ${seen.length}`, engine: "codex" }; };
  const row = () => rows(`msteams-bot:${appId}`).find(item => item.event_id === eventId);
  const first = teamsSurface();
  // The working message is cleared only after the card is up: the row is already closed by then.
  let statusWhenCleared = "";
  first.connector.remove = async () => { statusWhenCleared = row().status; };
  seedTeams(appId, native, eventId, "queued", { activity: body, serviceUrl: SERVICE });
  const one = await teamsOverIngest(appId, first, run);
  await until(() => first.cards.length === 1 && statusWhenCleared, "the choice card");
  assert.equal(statusWhenCleared, "done", "the asked turn's durable row closes the moment the card is posted");
  await one.transport.stop();
  assert.equal(row().status, "done");
  assert.equal(row().data, "{}", "it keeps no turn mark a later start could read as an interrupted turn");

  // The gateway restarts while the card waits.
  const second = teamsSurface();
  const two = await teamsOverIngest(appId, second, run);
  t.after(() => two.transport.stop());
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(seen.length, 1, "the original message is not re-run");
  assert.deepEqual(second.texts(), [], "no restart notice and no interruption notice");
  assert.equal(second.cards.length, 0);
  // The waiting card is answered by the new process.
  limited = false;
  const data = first.cards[0].card.actions.find(action => action.verb === HARNESS_SWITCH_ACTION).data;
  assert.match(cardText(await two.controls.onInvoke(teamsClick(appId, native, data))), /Switching this thread to Codex/);
  await until(() => seen.length === 2 && rows(`msteams-bot:${appId}`).every(item => item.status === "done"), "the chosen re-run");
  assert.equal(seen[1].text, "summarise the plan");
  assert.equal(harnessOf(await getThreadEngine(entry.slug, key)), "codex");
  assert.equal(rows(`msteams-bot:${appId}`).length, 2, "one message, one chosen re-run");
});

test("Teams: a daemon killed while the choice card was being posted re-runs the message once and retires that card", async t => {
  ask();
  const appId = randomUUID(), { native } = await teamsChat();
  const body = teamsActivity(appId, native, "summarise the plan"), eventId = activityFingerprint(body), namespace = `msteams-bot:${appId}`;
  const seen = [];
  let limited = true;
  const run = async args => { seen.push(args); if (limited) throw limitReached(); return { content: `answer ${seen.length}`, engine: "claude" }; };
  const first = teamsSurface();
  seedTeams(appId, native, eventId, "queued", { activity: body, serviceUrl: SERVICE });
  const one = await teamsOverIngest(appId, first, run);
  await until(() => first.cards.length === 1 && rows(namespace)[0].status === "done", "the choice card");
  await one.transport.stop();
  // The process died between the card reaching Teams and its row closing: the row is still a
  // running turn, and the card's record is on disk.
  getDb().prepare("UPDATE inbound_events SET status = 'running', owner = 'previous-process', data = ? WHERE namespace = ? AND event_id = ?")
    .run(toJson({ activity: body, serviceUrl: SERVICE, inboxTurn: 1 }), namespace, eventId);
  getDb().prepare("UPDATE thread_turn_receipts SET state = 'interrupted' WHERE request_id = ?").run(JSON.stringify(["inbox", namespace, eventId]));

  limited = false;
  const second = teamsSurface();
  const two = await teamsOverIngest(appId, second, run);
  t.after(() => two.transport.stop());
  await until(() => seen.length === 2 && rows(namespace)[0].status === "done", "the restart re-run");
  assert.ok(second.posted.some(payload => RERUN_NOTICE.test(payload.text || "")));
  const data = first.cards[0].card.actions.find(action => action.verb === HARNESS_SWITCH_ACTION).data;
  assert.match(cardText(await two.controls.onInvoke(teamsClick(appId, native, data))), /already been used, stopped, or expired/);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seen.length, 2, "the stale card cannot run the message a second time");
  assert.equal(rows(namespace).length, 1);
});

test("Teams: a click on that card before the restart re-run reaches its turn is refused, and the message runs once", async t => {
  ask();
  const appId = randomUUID(), { native, entry } = await teamsChat();
  const body = teamsActivity(appId, native, "summarise the plan"), eventId = activityFingerprint(body), namespace = `msteams-bot:${appId}`;
  const seen = [];
  let limited = true;
  const run = async args => { seen.push(args); if (limited) throw limitReached(); return { content: `answer ${seen.length}`, engine: "claude" }; };
  const first = teamsSurface();
  seedTeams(appId, native, eventId, "queued", { activity: body, serviceUrl: SERVICE });
  const one = await teamsOverIngest(appId, first, run);
  await until(() => first.cards.length === 1 && rows(namespace)[0].status === "done", "the choice card");
  await one.transport.stop();
  getDb().prepare("UPDATE inbound_events SET status = 'running', owner = 'previous-process', data = ? WHERE namespace = ? AND event_id = ?")
    .run(toJson({ activity: body, serviceUrl: SERVICE, inboxTurn: 1 }), namespace, eventId);
  getDb().prepare("UPDATE thread_turn_receipts SET state = 'interrupted' WHERE request_id = ?").run(JSON.stringify(["inbox", namespace, eventId]));

  // The re-run is claimed but held before its turn — intake gates, a held source session, or the
  // inbox's slots taken by other interrupted turns — while the person clicks the card.
  limited = false;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const second = teamsSurface();
  const two = await teamsOverIngest(appId, second, run, held);
  t.after(() => two.transport.stop());
  const data = first.cards[0].card.actions.find(action => action.verb === HARNESS_SWITCH_ACTION).data;
  assert.match(cardText(await two.controls.onInvoke(teamsClick(appId, native, data))), /already been used, stopped, or expired/);
  assert.equal(rows(namespace).length, 1, "the click queued no second run of the message");
  assert.match(cardText(await two.controls.onInvoke(teamsClick(appId, native, data))), /already been used, stopped, or expired/, "the card is retired, not waiting");
  release();
  await until(() => seen.length === 2 && rows(namespace)[0].status === "done", "the restart re-run");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seen.length, 2, "the message ran once after the restart");
  assert.equal(rows(namespace).length, 1);
  const engine = await getThreadEngine(entry.slug, `teams:${native}`);
  assert.ok(!engine || harnessOf(engine) === "claude", "the refused Switch pinned nothing");
});

test("Teams: a harness-choice re-run cut short before its turn started is announced, and Run again keeps the chosen harness", async t => {
  const appId = randomUUID(), native = `19:hs${randomUUID().replace(/-/g, "")}@unq.gbl.spaces`, choiceId = randomUUID();
  const body = teamsActivity(appId, native, "rebuild the report");
  // What the previous process left: the accepted choice's own event, running, with no turn mark
  // (it died in intake). Such a row is reported, not re-run, like any event that reached no turn.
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

test("Google Chat: Try again re-accepts the original event, and a restart under it re-runs it once, then reports it", async t => {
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
  let limited = true, release = null, failing = false;
  const run = async args => {
    seen.push(args);
    if (limited) throw Object.assign(new Error("Claude usage limit reached"), {
      details: { engine: "claude", providerError: true, providerKind: "usage_limit", replaySafe: true, toolUseCount: 0, askFallback: { to: "codex", kind: "usage_limit" } } });
    if (seen.length === 2) await new Promise(resolve => { release = resolve; });
    if (failing) throw limitReached();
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

  // The daemon restarts while such a re-run is in flight: the next process finds its row running,
  // its turn started, under an owner that is gone — and re-runs it once, like any turn.
  await transport.stop();
  const left = JSON.parse(rerun.data);
  assert.equal(left.inboxTurn, 1, "the running re-run is marked as a turn");
  const interrupted = `harness:${randomUUID()}`, ns = namespace();
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'running', ?, 'previous-process', ?)")
    .run(ns, interrupted, JSON.stringify([`gchat:${space}`, thread]), Date.now(), toJson(left));
  const status = () => rows(ns).find(row => row.event_id === interrupted).status;
  let before = posted.length;
  transport = await start();
  await until(() => status() === "done", "the one re-run");
  assert.equal(seen.length, 3, "the interrupted re-run runs again by itself");
  assert.equal(seen[2].text, "summarise the plan");
  assert.equal(seen[2].authorId, ana.email);
  assert.ok(posted.slice(before).some(payload => RERUN_NOTICE.test(payload.text || "") && payload.threadKey === thread), "the thread is told it is being picked up");
  assert.ok(edited.some(payload => /answer to summarise the plan/.test(payload.text || "")));
  assert.equal(cards.length, 1, "no new choice card");

  // A second restart during that re-run: the bound is spent, so it is reported and nothing runs.
  await transport.stop();
  getDb().prepare("UPDATE inbound_events SET status = 'running', owner = 'previous-process', data = ? WHERE namespace = ? AND event_id = ?")
    .run(toJson({ ...left, inboxRerun: "used" }), ns, interrupted);
  before = posted.length;
  transport = await start();
  await until(() => posted.slice(before).some(payload => GAVE_UP_NOTICE.test(payload.text || "")), "the 'interrupted repeatedly' notice");
  assert.equal(posted.at(-1).threadKey, thread);
  assert.equal(seen.length, 3, "never a second automatic re-run");

  // A re-run that fails on the provider again asks again: the new card carries the original
  // event, and the thread waits on a click instead of looping.
  await transport.stop();
  const again = `harness:${randomUUID()}`;
  getDb().prepare("INSERT INTO inbound_events(namespace, event_id, conversation_id, status, created_ms, owner, data) VALUES (?, ?, ?, 'running', ?, 'previous-process', ?)")
    .run(ns, again, JSON.stringify([`gchat:${space}`, thread]), Date.now(), toJson(left));
  failing = true;
  transport = await start();
  await until(() => cards.length === 2 && rows(ns).find(row => row.event_id === again).status === "done", "the second choice card");
  assert.equal(seen.length, 4);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(seen.length, 4, "nothing runs until someone clicks");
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
