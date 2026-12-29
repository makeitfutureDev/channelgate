import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import express from "express";
import { ensureTestEnv } from "./helpers.js";
import { invalidateConversationMembers } from "../src/slack/members.js";
ensureTestEnv();
// A delegated turn into a thread with earlier messages and no session starts with them
// (src/gateway/delegated-thread-context.ts); what follows the excerpt is the request.
const requestOf = (text) => String(text).replace(/^\[Thread context[\s\S]*?\[End of earlier thread context\.\]\n\n/, "");
const { getDb } = await import("../src/db/index.js");
const { storedConversationInfo, storedPublicListing } = await import("./fixtures/slack-stored-privacy.ts");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { createRunQueue } = await import("../src/slack/util.js");
const { createCallManager, buildSystemInstruction, buildChatgptInstruction, TOOL_DECLARATIONS, VOICE_CALL_ORIGIN, VOICE_ENGINE } = await import("../src/gateway/voice/calls.js");
const { createActivityRouter, createActivityGrantUrl, resetActivityStateForTests, activityCallPath } = await import("../src/web/activity.js");
const { CALL_WORKLET_PATH } = await import("../src/web/call-overlay.js");
const { menuButtons } = await import("../src/slack/footer.js");
const { handleReplyCallAction, REPLY_CALL_ACTION_ID } = await import("../src/slack/call-button.js");
const { RUN_ORIGINS, PRINCIPAL_KIND_BY_ORIGIN } = await import("../src/engines/contract.js");

class FakeSession extends EventEmitter {
  static instances = [];
  constructor(options) { super(); this.options = options; this.ready = false; this.audio = []; this.texts = []; this.responses = []; this.closed = false; FakeSession.instances.push(this); }
  sendAudio(buffer) { if (!this.ready) return false; this.audio.push(buffer); return true; }
  sendText(text) { if (!this.ready) return false; this.texts.push(text); return true; }
  sendToolResponse(response) { this.responses.push(response); return true; }
  close() { this.closed = true; }
  live() { this.ready = true; this.emit("ready"); }
}
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
// Waits until `predicate()` holds instead of guessing a fixed delay: under coverage
// instrumentation on a loaded CI runner a task's turn can take far longer than a few ticks.
async function until(predicate, label, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await tick(5);
  }
}
async function channel(id = "C_WORK", { type = "channel", access = "approved", name } = {}) {
  await upsertChannelEntry(id, { name: name || `#${id.toLowerCase()}`, type, isDM: type === "im" });
  const entry = await getChannelEntry(id);
  await saveChannelMeta(entry.slug, { access, isDM: type === "im" });
  return entry;
}
const ROWS = [
  { channel_id: "C_WORK", thread_ts: "55.000001", title: "Build the voice page", channelName: "#c_work", status: "working", last_message_ms: 3_000 },
  { channel_id: "C_SALES", thread_ts: "44.000001", title: "Pipeline review for Q4", channelName: "#c_sales", status: "waiting", last_message_ms: 2_000 },
  { channel_id: "C_WORK", thread_ts: "33.000001", title: "Old deploy fix", channelName: "#c_work", status: "done", last_message_ms: 1_000 },
];
function fixture(overrides = {}) {
  FakeSession.instances = [];
  const posted = [], records = [], delivered = [], runs = [], logs = [], memories = [], snapshots = [], dms = [];
  // Slack answers the privacy check as the store says (src/slack/conversation-privacy.ts), so a
  // stored public channel is confirmed public as it would be by the app's own listing.
  const client = { chat: { postMessage: async () => ({ ts: "1.1" }) }, users: { conversations: storedPublicListing },
    conversations: { replies: async () => ({ messages: [] }), info: storedConversationInfo } };
  const manager = createCallManager({
    getConfig: () => ({ enabled: true, apiKey: "AIzaTestKey_0123456789abc", model: "gemini-3.8-live", voice: "Kore" }),
    createSession: (options) => new FakeSession(options),
    runner: async (args) => { runs.push(args); await tick(5); return { content: "Done: I built it and ran the tests.", engine: "claude", usage: { input_tokens: 10, output_tokens: 5 } }; },
    queue: createRunQueue(), progress: () => null,
    deliver: async (_client, args) => { delivered.push(args); }, record: async (row) => { records.push(row); },
    post: async (_client, args) => { posted.push(args); const messageId = `${posted.length}00.000100`; Object.defineProperty(args, "id", { value: messageId, enumerable: false }); return { messageId }; },
    // The call's record in the caller's own direct message, and the links between threads.
    directMessage: async (_client, args) => { dms.push(args); return { messageId: "900.000001", conversationId: "D_MINE" }; },
    link: async (_client, channelId, threadKey) => `https://chat.example/${channelId}/${threadKey}`,
    directory: async () => null, log: async (...args) => { logs.push(args); },
    readThread: async (_client, _channel, _thread, { limit } = {}) => [{ ts: "1", from: "U_MINE", text: "Earlier message" }, { ts: "2", from: "agent", text: "Earlier reply" }].slice(0, limit),
    snapshot: async (_client, _owner, requested) => {
      snapshots.push(requested);
      const needle = String(requested.search || "").toLowerCase();
      const rows = ROWS.filter((row) => requested.filter === "all-statuses" || (requested.filter === "all" ? row.status !== "done" : row.status === requested.filter))
        .filter((row) => !needle || `${row.title} ${row.channelName}`.toLowerCase().includes(needle));
      return { rows, total: rows.length, unavailable: false };
    },
    saveMemory: async (entry) => { memories.push(entry); return { saved: true, slug: "dm-u-mine" }; },
    endCallGraceMs: 5, idleMs: 60_000, ...overrides,
  });
  return { manager, posted, records, delivered, runs, logs, memories, snapshots, client, dms,
    // The call's hub in a channel (its opening post), the posts in a thread, and the record's posts.
    hub: (channelId) => posted.find((p) => p.conversationId === channelId && !p.threadKey && /Voice call — /.test(p.text)),
    inThread: (channelId, threadKey) => posted.filter((p) => p.conversationId === channelId && p.threadKey === threadKey),
    record: () => posted.filter((p) => p.conversationId === "D_MINE" && p.threadKey === "900.000001") };
}

beforeEach(async () => {
  resetActivityStateForTests();
  for (const table of ["slack_threads", "sessions", "channels", "channel_meta", "usage", "events", "thread_overrides", "followup_done", "conversation_hubs"]) getDb().exec(`DELETE FROM ${table}`);
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu" });
  await setUser("U_NOPE", { approved: false, isAdmin: false, name: "Stranger" });
  saveSettings({ voiceCallsEnabled: false, geminiApiKey: "" });
});

test("both Google key shapes are accepted and anything that could break the URL is refused", async () => {
  const { isGeminiApiKey, getVoiceCallConfig } = await import("../src/config/settings.js");
  for (const key of ["AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r", "AQ.Ab1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD5eF6gH7i"]) assert.equal(isGeminiApiKey(key), true, key);
  for (const key of ["short", "AQ.key with space 0123456789", "AQ.key&x=1_0123456789abcdef", "AQ.key\"0123456789abcdefgh", "x".repeat(257), 42, null]) assert.equal(isGeminiApiKey(key), false, String(key));
  saveSettings({ voiceCallsEnabled: true, geminiApiKey: "AQ.Ab1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD5eF6gH7i" });
  assert.equal(getVoiceCallConfig().apiKey, "AQ.Ab1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD5eF6gH7i");
  saveSettings({ voiceCallsEnabled: false, geminiApiKey: "" });
});

test("voice_call is a registered interactive user origin that never escalates", async () => {
  assert.ok(RUN_ORIGINS.includes(VOICE_CALL_ORIGIN));
  assert.equal(PRINCIPAL_KIND_BY_ORIGIN[VOICE_CALL_ORIGIN], "user");
  const { mayEscalate } = await import("../src/gateway/run.js");
  assert.equal(mayEscalate({ meta: { adminMode: true }, isAdminAuthor: true, origin: VOICE_CALL_ORIGIN }), false);
});

test("a call is refused without configuration, for an unknown conversation and for an unapproved caller", async () => {
  await channel();
  const off = fixture({ getConfig: () => ({ enabled: true, apiKey: "" }) });
  await assert.rejects(off.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: off.client }), (e) => e.status === 503);
  assert.equal(off.manager.available(), false);
  const f = fixture();
  assert.equal(f.manager.available(), true);
  await assert.rejects(f.manager.start({ ownerId: "U_MINE", channelId: "C_NOPE", client: f.client }), (e) => e.status === 404);
  await assert.rejects(f.manager.start({ ownerId: "U_NOPE", channelId: "C_WORK", client: f.client }), (e) => e.status === 403);
  await assert.rejects(f.manager.start({ ownerId: "U_NOPE", client: f.client }), (e) => e.status === 403, "an unbound call still needs an approved caller");
  await assert.rejects(f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK" }), (e) => e.status === 400);
  await assert.rejects(f.manager.start({ ownerId: "U_MINE", threadTs: "1.1", client: f.client }), (e) => e.status === 400, "a thread needs its conversation");
  assert.equal(f.posted.length, 0, "a refused call posts nothing");
  assert.equal(FakeSession.instances.length, 0);
});

test("a call without a thread binds at the channel's top level and posts nothing there, with a thread reads the context without posting into it, opens its record in the caller's direct message, and the voice gets the caller's recent conversations", async () => {
  await channel();
  const f = fixture();
  const fresh = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client, teamId: "T_WORK" });
  assert.equal(fresh.threadTs, "");
  assert.equal(f.posted.length, 0, "no placeholder root: the first task becomes the visible channel message");
  assert.equal(f.dms.length, 1, "the call's record is opened in the caller's own direct message");
  assert.equal(f.dms[0].userId, "U_MINE");
  assert.match(f.dms[0].text, /^📞 \*Voice call with the agent\* — started \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. The transcript, every request with how it ended and each channel's hub thread are collected here\.$/);
  assert.equal(fresh.channelName, "#c_work"); assert.equal(fresh.callerName, "Tiberiu"); assert.equal(fresh.model, "gemini-3.8-live");
  assert.deepEqual(fresh.bound, { channelId: "C_WORK", channelName: "#c_work", threadTs: "", title: "", topLevel: true });
  const session = FakeSession.instances[0];
  assert.equal(session.options.apiKey, "AIzaTestKey_0123456789abc");
  assert.deepEqual(session.options.tools, TOOL_DECLARATIONS);
  assert.match(session.options.systemInstruction, /voice connection between Tiberiu and/);
  assert.match(session.options.systemInstruction, /currently in the Slack conversation #c_work, at the channel's top level/);
  assert.doesNotMatch(session.options.systemInstruction, /new and empty/);
  // The initial list: the caller's open conversations, most recent first, done ones excluded.
  assert.match(session.options.systemInstruction, /1\. \[C_WORK:55\.000001\] #c_work — Build the voice page \(working/);
  assert.match(session.options.systemInstruction, /2\. \[C_SALES:44\.000001\] #c_sales — Pipeline review for Q4 \(waiting/);
  assert.doesNotMatch(session.options.systemInstruction, /Old deploy fix/);
  assert.equal(f.snapshots[0].filter, "all");
  assert.equal(f.manager.size(), 1);
  // The same person calling again replaces their earlier call.
  const bound = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  assert.equal(f.manager.size(), 1);
  assert.equal(f.manager.get(fresh.id), null);
  assert.equal(bound.threadTs, "55.000001");
  assert.equal(f.inThread("C_WORK", "55.000001").length, 0, "nothing of the call is posted into the conversation it works with");
  const second = FakeSession.instances[1];
  assert.match(second.options.systemInstruction, /Tiberiu: Earlier message\nAgent: Earlier reply/);
  assert.match(second.options.systemInstruction, /only knowledge of it; it may not be complete — use read_thread for more/);
  assert.match(buildSystemInstruction({ callerName: "A", channelName: "#x", isAdmin: true }), /organization admin/);
  assert.match(buildSystemInstruction({ callerName: "A", channelName: "#x" }), /offer to dispatch a search.*never guess/i);
  assert.match(buildSystemInstruction({ callerName: "A" }), /not in any conversation yet/);
  assert.match(buildSystemInstruction({ callerName: "A", channelName: "#x" }), /new and empty/, "a thread without readable messages is said to be empty");
  // The relay contract: the voice is the line between the caller and the agent, not the agent.
  const relay = buildSystemInstruction({ callerName: "A", channelName: "#x", agentName: "Atlas" });
  assert.match(relay, /You are NOT that agent and you do not have its knowledge, files, tools or memory/);
  assert.match(relay, /Assume nothing\. You know exactly three things/);
  assert.match(relay, /not in a message you have read, do not answer from your own knowledge: dispatch the question to the channel agent with run_task/);
  assert.match(relay, /call read_thread with a larger limit first, then run_task/);
  assert.match(relay, /Every action and every question for the agent goes through run_task/);
  assert.match(relay, /never announce an outcome before the \[gateway\] message brings it/);
  assert.match(relay, /Relay it for the caller in one or two spoken sentences without adding anything of your own/);
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "run_task").description, /only source of truth.*every question whose answer is not literally in a message you have read/);
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "read_thread").description, /only report what the messages literally say/);
  await f.manager.end(bound.id, "U_MINE");
});

test("both voices send the agent only requests: a remark that asks for nothing stays conversation", async () => {
  const { DISPATCH_REQUESTS_ONLY_RULE } = await import("../src/gateway/voice/calls.js");
  assert.match(DISPATCH_REQUESTS_ONLY_RULE, /only when the caller asks for something: a task to do or a question to answer/);
  assert.match(DISPATCH_REQUESTS_ONLY_RULE, /statement or remark that asks for nothing[^.]*which conversation this is[^.]*is conversation, not a request: acknowledge it yourself in a few words and send nothing/);
  assert.match(DISPATCH_REQUESTS_ONLY_RULE, /cannot tell whether they want something done, ask them in one short question instead of sending it/);
  // A goodbye said with a "thanks" still ends the call: call controls are never treated as remarks.
  assert.match(DISPATCH_REQUESTS_ONLY_RULE, /Call controls are not remarks[^.]*moving the call to another conversation, marking a thread done, and ending the call when the caller says goodbye or asks to hang up/);
  // Gemini: the rule follows "every action and every question goes through run_task", so the
  // routing rule cannot be read as "send every utterance".
  const gemini = buildSystemInstruction({ callerName: "A", channelName: "#x" });
  const routing = gemini.indexOf("Every action and every question for the agent goes through run_task");
  assert.ok(routing >= 0 && gemini.indexOf(DISPATCH_REQUESTS_ONLY_RULE) > routing, "the requests-only rule follows the run_task routing rule");
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "run_task").description, /Never for a statement or remark that asks for nothing/);
  // GPT-Live delegates instead of calling tools; the same rule bounds its delegation policy.
  const gpt = buildChatgptInstruction({ callerName: "A", channelName: "#x" });
  assert.ok(gpt.indexOf(DISPATCH_REQUESTS_ONLY_RULE) > gpt.indexOf("Delegation policy."), "GPT-Live's delegation policy carries the same rule");
  for (const prompt of [gemini, gpt]) assert.equal(prompt.split(DISPATCH_REQUESTS_ONLY_RULE).length, 2, "stated exactly once");
});

test("at a channel's top level the first spoken task is posted as a new channel message whose thread the call follows", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  session.live();
  session.emit("input_transcript", { text: "Please build the export" });
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Build the export and run the tests" } });
  session.emit("tool_call", { id: "c2", name: "run_task", args: { request: "Then deploy it" } });
  // Wait for both turns rather than a fixed 80 ms: on a loaded host the second can start later.
  for (const deadline = Date.now() + 10_000; (f.runs.length < 2 || f.delivered.length < 2) && Date.now() < deadline;) await tick(10);
  // The call's hub in #c_work, then one root message carrying the request itself, linking to the
  // hub; the second request lands inside the request's thread.
  const hub = f.hub("C_WORK");
  assert.match(hub.text, /^📞 \*Voice call — Tiberiu\*, .* UTC\. What is said about #c_work during this call and every request sent to its threads are collected here · <https:\/\/chat\.example\/D_MINE\/900\.000001\|call record>\.$/);
  const roots = f.posted.filter((p) => p.conversationId === "C_WORK" && !p.threadKey && p !== hub);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].text, `🎙️ *Tiberiu (voice call):* Build the export and run the tests\n\n_↪ from <https://chat.example/C_WORK/${hub.id}|voice call>_`);
  assert.doesNotMatch(f.posted.map((p) => p.text).join("\n"), /Voice call\* — Tiberiu is talking/, "no placeholder root is ever posted");
  const rootTs = roots[0].id;
  // The record links the hub; the hub lists each request with a link to its thread.
  assert.match(f.record()[0].text, new RegExp(`📍 Hub in #c_work: <https://chat\\.example/C_WORK/${hub.id.replace(".", "\\.")}\\|open>`));
  const lines = f.inThread("C_WORK", hub.id).map((p) => p.text);
  assert.ok(lines.includes(`🎙️ *Task 1* → <https://chat.example/C_WORK/${rootTs}|a new conversation>: Build the export and run the tests`), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith(`✅ *Task 1 finished* — <https://chat.example/C_WORK/${rootTs}|open>`)));
  const inThread = f.posted.filter((p) => p.threadKey === rootTs && /voice call\)/.test(p.text));
  assert.equal(inThread.length, 1); assert.match(inThread[0].text, /Then deploy it/);
  assert.deepEqual(f.runs.map((r) => r.threadKey), [rootTs, rootTs]);
  assert.equal(f.runs[0].authorId, "U_MINE"); assert.equal(f.runs[0].origin, VOICE_CALL_ORIGIN);
  assert.equal(f.delivered.length, 2); assert.equal(f.delivered[0].threadKey, rootTs);
  const started = session.responses.find((r) => r.id === "c1");
  assert.equal(started.response.task, 1); assert.match(started.response.note, /Posted as a new message in the channel; the call now follows that thread/);
  assert.equal(session.responses.find((r) => r.id === "c2").response.note, undefined);
  const live = f.manager.get(call.id);
  assert.equal(live.bound.threadTs, rootTs); assert.equal(live.bound.title, "Build the export and run the tests");
  assert.deepEqual(seen.filter((e) => e.type === "bound").at(-1), { type: "bound", channelId: "C_WORK", channelName: "#c_work", threadTs: rootTs, title: "Build the export and run the tests", topLevel: false });
  assert.ok(f.logs.some(([name, data]) => name === "voice_call_bound" && data.topLevel === true && data.threadTs === ""));
  assert.ok(f.logs.some(([name, data]) => name === "voice_call_bound" && data.opened === true && data.threadTs === rootTs));
  // Hang-up: the hub gets the closing line; the record gets the whole call; the task's thread nothing more.
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  assert.match(f.inThread("C_WORK", hub.id).at(-1).text, /^📞 \*Voice call ended\* — 1 min · 2 tasks here · ~\$0\.0000 voice · <https:\/\/chat\.example\/D_MINE\/900\.000001\|call record>$/);
  const summary = f.record().find((p) => /Voice call ended/.test(p.text));
  assert.match(summary.text, /Voice call ended\* — 1 min · 2 tasks/);
  assert.match(summary.text, new RegExp(`\\*Channels:\\* #c_work \\(<https://chat\\.example/C_WORK/${hub.id.replace(".", "\\.")}\\|hub>\\)`));
  assert.match(summary.text, /1\. Build the export and run the tests — done \(<https:\/\/chat\.example\/C_WORK\/[\d.]+\|thread>\) · #c_work/);
  assert.match(summary.text, /2\. Then deploy it — done/);
  assert.equal(f.inThread("C_WORK", rootTs).filter((p) => /Voice call/.test(p.text)).length, 0, "no call summary in the task's thread");
  const { readCallHistory } = await import("../src/gateway/voice/history.js");
  const saved = readCallHistory(call.id, "U_MINE", "T_WORK");
  assert.equal(saved.threads.length, 2); assert.equal(saved.threads[0].threadTs, rootTs); assert.equal(saved.threads[0].title, "Build the export and run the tests");
  assert.deepEqual({ threadTs: saved.threads[1].threadTs, hub: saved.threads[1].hub }, { threadTs: hub.id, hub: true });
  assert.match(f.memories[0].text, /worked in #c_work "Build the export and run the tests"; tasks: "Build the export and run the tests" \(done\), "Then deploy it" \(done\)$/);
});

test("the in-flight task cap is per conversation: a fourth task in one thread is refused while another thread starts at once", async () => {
  await channel(); await channel("C_SALES");
  let release; const held = new Promise((resolve) => { release = resolve; });
  const started = [];
  const f = fixture({ runner: async (args) => { started.push(args); await held; return { content: "ok", engine: "claude" }; } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  for (const id of ["a", "b", "c", "d"]) { session.emit("tool_call", { id, name: "run_task", args: { request: `Task ${id}` } }); await tick(10); }
  assert.equal(session.responses.find((r) => r.id === "c").response.status, "started");
  assert.match(session.responses.find((r) => r.id === "d").response.error, /Three tasks are already in progress in this conversation.*switch to another conversation/);
  session.emit("tool_call", { id: "s", name: "switch_conversation", args: { id: "C_SALES:44.000001" } });
  await tick(20);
  session.emit("tool_call", { id: "e", name: "run_task", args: { request: "Task e" } });
  await tick(20);
  assert.equal(session.responses.find((r) => r.id === "e").response.status, "started", "another conversation is not held back by the first one's backlog");
  assert.equal(started.length, 2, "one turn per thread runs; the rest of #c_work's tasks wait on its own queue");
  assert.deepEqual(started.map((r) => r.threadKey).sort(), ["44.000001", "55.000001"]);
  release(); await tick(60);
  await f.manager.end(call.id, "U_MINE");
});

test("leaving a channel with nothing said posts nothing; with speech, it goes into the call's hub there, and coming back continues the same hub", async () => {
  await channel(); await channel("C_SALES");
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "t1", name: "switch_conversation", args: { channel: "c_sales" } });
  await tick(20);
  const moved = session.responses.at(-1).response;
  assert.equal(moved.topLevel, true); assert.match(moved.note, /top level of the channel: the next run_task is posted as a new channel message/);
  assert.equal(f.posted.length, 0, "leaving a channel where nothing was said posts nothing");
  session.emit("input_transcript", { text: "Just thinking aloud here" }); session.emit("turn_complete");
  await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_WORK" });
  const hub = f.hub("C_SALES");
  assert.ok(hub, "the call's hub in #c_sales is opened for what was said there");
  const said = f.inThread("C_SALES", hub.id);
  assert.match(said[0].text, /^🗣️ \*What was said\* — 1 min\n> \*Tiberiu:\* Just thinking aloud here$/);
  assert.match(f.record()[0].text, /📍 Hub in #c_sales/);
  assert.match(session.texts.at(-1), /now at the top level of #c_work: the next run_task is posted as a new channel message[\s\S]*You have read no messages here/);
  // Back to #c_sales in the same call: the same hub continues.
  session.emit("input_transcript", { text: "Back in work" }); session.emit("turn_complete");
  await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES" });
  session.emit("input_transcript", { text: "And sales again" }); session.emit("turn_complete");
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  assert.equal(f.posted.filter((p) => p.conversationId === "C_SALES" && !p.threadKey).length, 1, "one hub per call and channel");
  assert.ok(f.inThread("C_SALES", hub.id).some((p) => /And sales again/.test(p.text)));
  assert.ok(f.inThread("C_WORK", f.hub("C_WORK").id).some((p) => /Back in work/.test(p.text)));
  const summary = f.record().find((p) => /Voice call ended/.test(p.text));
  assert.match(summary.text, /Voice call ended\* — 1 min · 0 tasks[\s\S]*\*Channels:\* #c_sales \(<[^>]+\|hub>\) · #c_work/);
  const transcript = f.record().find((p) => /Transcript/.test(p.text));
  assert.match(transcript.text, /> \*Tiberiu:\* Just thinking aloud here\n> \*Tiberiu:\* Back in work\n> \*Tiberiu:\* And sales again/);
});

test("a hidden phone suspends the call for a grace window that audio or a new event stream cancels", async () => {
  await channel();
  const f = fixture({ suspendGraceMs: 40 });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  assert.throws(() => f.manager.suspend(call.id, "U_OTHER"), (e) => e.status === 404);
  assert.equal(f.manager.suspend(call.id, "U_MINE"), true);
  assert.equal(f.manager.suspend(call.id, "U_MINE"), true, "a repeated beacon does not shorten the window");
  assert.deepEqual(seen.at(-1), { type: "suspended", graceMs: 40 });
  await tick(15);
  f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2]));
  assert.equal(seen.at(-1).type, "resumed");
  await tick(60);
  assert.ok(f.manager.get(call.id), "resumed audio keeps the call alive past the grace window");
  f.manager.suspend(call.id, "U_MINE", 30);
  f.manager.subscribe(call.id, "U_MINE", () => {});
  await tick(50);
  assert.ok(f.manager.get(call.id), "a reconnecting event stream also cancels the suspension");
  f.manager.suspend(call.id, "U_MINE", 20);
  await tick(50);
  assert.equal(f.manager.get(call.id), null);
  assert.equal(seen.at(-1).type, "ended"); assert.match(seen.at(-1).reason, /device went away/);
});

test("an unbound call lists, searches and switches conversations, posting each channel's segment into the call's hub there", async () => {
  await channel(); await channel("C_SALES");
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  assert.equal(call.bound, null); assert.equal(call.threadTs, ""); assert.equal(f.posted.length, 0, "an unbound call posts nothing until it joins a conversation");
  const session = FakeSession.instances[0];
  assert.match(session.options.systemInstruction, /not in any conversation yet/);
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  assert.equal(seen[0].bound, null);
  session.live();
  session.emit("tool_call", { id: "t0", name: "run_task", args: { request: "do it" } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /not in a conversation yet/);
  session.emit("tool_call", { id: "t1", name: "list_conversations", args: {} });
  await tick();
  const listed = session.responses.at(-1).response;
  assert.deepEqual(listed.conversations.map((c) => c.id), ["C_WORK:55.000001", "C_SALES:44.000001"]);
  assert.equal(listed.conversations[0].channel, "#c_work"); assert.equal(listed.conversations[0].status, "working");
  assert.equal(listed.total, 2); assert.equal(listed.more, false);
  session.emit("tool_call", { id: "t2", name: "list_conversations", args: { status: "all", channel: "c_work", limit: 1 } });
  await tick();
  const filtered = session.responses.at(-1).response;
  assert.deepEqual(filtered.conversations.map((c) => c.id), ["C_WORK:55.000001"]); assert.equal(filtered.total, 2); assert.equal(filtered.more, true);
  session.emit("tool_call", { id: "t3", name: "search_conversations", args: { query: "pipeline" } });
  await tick();
  assert.deepEqual(session.responses.at(-1).response.conversations.map((c) => c.title), ["Pipeline review for Q4"]);
  session.emit("tool_call", { id: "t4", name: "search_conversations", args: { query: "   " } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /what to search/);
  // Switch to the sales thread: nothing is posted there and its context comes back to the voice.
  session.emit("input_transcript", { text: "Open the pipeline review" });
  session.emit("tool_call", { id: "t5", name: "switch_conversation", args: { id: "C_SALES:44.000001" } });
  await tick(20);
  const switched = session.responses.at(-1);
  assert.equal(switched.scheduling, "INTERRUPT");
  assert.equal(switched.response.switched, true); assert.equal(switched.response.conversation, "#c_sales"); assert.equal(switched.response.title, "Pipeline review for Q4");
  assert.deepEqual(switched.response.recentMessages, [{ from: "Tiberiu", text: "Earlier message" }, { from: "Agent", text: "Earlier reply" }]);
  assert.deepEqual(seen.at(-1), { type: "bound", channelId: "C_SALES", channelName: "#c_sales", threadTs: "44.000001", title: "Pipeline review for Q4", topLevel: false });
  assert.equal(f.posted.length, 0, "joining a thread posts nothing into it");
  // A task runs in the current conversation; then the call moves to a new thread in #c_work.
  session.emit("tool_call", { id: "t6", name: "run_task", args: { request: "Summarize the pipeline" } });
  // Wait for the answer itself, not for a fixed delay: on a slow runner the turn had started but
  // its delivery had not happened after 40 ms, and the next line read `delivered[0]` of nothing.
  await until(() => f.delivered.length > 0, "the task's answer is delivered in the sales thread");
  assert.equal(f.runs[0].channelId, "C_SALES"); assert.equal(f.runs[0].threadKey, "44.000001");
  assert.equal(f.delivered[0].channel, "C_SALES");
  session.emit("output_transcript", { text: "Started the summary." }); session.emit("turn_complete");
  session.emit("tool_call", { id: "t7", name: "switch_conversation", args: { channel: "c_work" } });
  await tick(20);
  const moved = session.responses.at(-1).response;
  assert.equal(moved.switched, true); assert.equal(moved.conversation, "#c_work"); assert.equal(moved.topLevel, true); assert.deepEqual(moved.recentMessages, []);
  // What was said before and in #c_sales — the request to open it included — is in its hub, with the task's lines.
  const salesHub = f.hub("C_SALES");
  const hubPosts = f.inThread("C_SALES", salesHub.id).map((p) => p.text);
  assert.ok(hubPosts.some((text) => /^🎙️ \*Task 1\* → <https:\/\/chat\.example\/C_SALES\/44\.000001\|Pipeline review for Q4>: Summarize the pipeline$/.test(text)), hubPosts.join("\n"));
  assert.ok(hubPosts.some((text) => /^✅ \*Task 1 finished\* — <https:\/\/chat\.example\/C_SALES\/44\.000001\|open>\n> Done: I built it/.test(text)));
  assert.ok(hubPosts.some((text) => /> \*Tiberiu:\* Open the pipeline review\n> \*Agent:\* Started the summary\./.test(text)));
  assert.equal(f.inThread("C_SALES", "44.000001").filter((p) => !/voice call\)/.test(p.text)).length, 0, "only the request itself is posted in the thread");
  assert.equal(f.posted.filter((p) => p.conversationId === "C_WORK").length, 0, "a top-level binding posts nothing until a task or the summary");
  session.emit("tool_call", { id: "t8", name: "switch_conversation", args: { channel: "nowhere" } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /No channel named "nowhere"/);
  session.emit("tool_call", { id: "t9", name: "switch_conversation", args: { id: "garbage" } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /not a conversation id/);
  session.emit("tool_call", { id: "t10", name: "switch_conversation", args: {} });
  await tick();
  assert.match(session.responses.at(-1).response.error, /conversation id or a channel name/);
  // Switching to a conversation the caller may not post in is refused by the access rule.
  await channel("C_PRIVATE", { access: "admins" });
  session.emit("tool_call", { id: "t11", name: "switch_conversation", args: { channel: "c_private" } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /not authorized/);
  // Hang up: the whole call is in the record, nothing was said in #c_work so it has no hub, and the DM memory gets one line.
  session.emit("usage", { delta: { audioIn: 1000, textIn: 100, audioOut: 500, textOut: 50 } });
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  assert.equal(f.hub("C_WORK"), undefined);
  const summary = f.record().find((p) => /Voice call ended/.test(p.text));
  assert.match(summary.text, /Voice call ended\* — 1 min · 1 task · ~\$0\.0093 voice/);
  assert.match(summary.text, /\*Channels:\* #c_sales \(<[^>]+\|hub>\)/);
  assert.match(summary.text, /1\. Summarize the pipeline — done \(<https:\/\/chat\.example\/C_SALES\/44\.000001\|thread>\) · #c_sales/);
  assert.match(f.inThread("C_SALES", salesHub.id).at(-1).text, /Voice call ended\* — 1 min · 1 task here/);
  assert.equal(f.memories.length, 1);
  assert.equal(f.memories[0].ownerId, "U_MINE");
  assert.match(f.memories[0].text, /^Voice call on \d{4}-\d{2}-\d{2} \(1 min\): worked in #c_sales "Pipeline review for Q4", #c_work; tasks: "Summarize the pipeline" \(done\)$/);
  const usage = f.records.find((r) => r.engine === VOICE_ENGINE);
  assert.equal(usage.channelId, "C_WORK"); assert.equal(usage.result.costUSD, 0.0093);
  assert.ok(f.logs.some(([name, data]) => name === "voice_call_ended" && data.visited === 2 && data.memorySaved === true));
});

test("run_task posts the spoken request, runs a turn as the caller in the bound thread and reports back to the voice", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  const seen = [];
  const unsubscribe = f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  assert.equal(seen[0].type, "state"); assert.equal(seen[0].status, "connecting"); assert.equal(seen[0].bound.channelName, "#c_work");
  session.live();
  assert.equal(seen.at(-1).type, "ready");
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Build the voice page and run the tests" } });
  await tick(40);
  assert.deepEqual(session.responses[0], { id: "c1", name: "run_task", response: { status: "started", task: 1, conversation: "#c_work", sent: "Build the voice page and run the tests" }, scheduling: "SILENT" });
  const request = f.posted.find((p) => /voice call\)/.test(p.text));
  assert.equal(request.threadKey, "55.000001");
  assert.match(request.text, /Tiberiu \(voice call\):\* Build the voice page/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].authorId, "U_MINE"); assert.equal(f.runs[0].origin, VOICE_CALL_ORIGIN);
  assert.equal(f.runs[0].threadKey, "55.000001"); assert.equal(f.runs[0].channelId, "C_WORK"); assert.equal(f.runs[0].workspaceId, "T_WORK");
  assert.equal(f.runs[0].untrustedPrincipal, undefined, "the caller is a trusted, authenticated person");
  assert.equal(f.delivered.length, 1); assert.equal(f.delivered[0].footer, true); assert.equal(f.delivered[0].threadKey, "55.000001");
  assert.equal(f.records[0].taskKind, "voice-task"); assert.equal(f.records[0].authorId, "U_MINE"); assert.equal(f.records[0].engine, "claude");
  assert.match(session.texts[0], /^\[gateway\] Task 1 finished\. Result: Done: I built it/);
  const tasks = seen.filter((e) => e.type === "task");
  assert.deepEqual(tasks.map((t) => t.status), ["queued", "running", "done"]);
  assert.match(tasks.at(-1).summary, /Done: I built it/);
  session.emit("tool_call", { id: "c2", name: "check_tasks", args: {} });
  await tick();
  const listed = session.responses.at(-1).response.tasks;
  assert.equal(typeof listed[0].seconds, "number", "check_tasks says how long each task has run");
  assert.deepEqual(listed.map(({ seconds: _seconds, ...rest }) => rest), [{ task: 1, status: "done", conversation: "#c_work", request: "Build the voice page and run the tests", summary: "Done: I built it and ran the tests." }]);
  // The agent got the request as spoken plus the voice note: mishearings, the spoken-answer shape.
  assert.match(requestOf(f.runs[0].text), /^Build the voice page and run the tests\n\n\[Voice call note/);
  assert.match(f.runs[0].text, /spoken by Tiberiu on a live voice call/);
  assert.match(f.runs[0].text, /start with one plain sentence that states the outcome/);
  assert.equal(f.runs[0].overrides, undefined, "normal task speed keeps the thread's own effort");
  session.emit("tool_call", { id: "c3", name: "read_thread", args: { limit: 1 } });
  await tick();
  assert.deepEqual(session.responses.at(-1).response, { about: 'These messages are from the thread "Build the voice page" in #c_work, the conversation the call is in.',
    conversation: "#c_work", title: "Build the voice page", current: true, messages: [{ from: "Tiberiu", text: "Earlier message" }] });
  session.emit("tool_call", { id: "c4", name: "run_task", args: { request: "   " } });
  await tick();
  assert.match(session.responses.at(-1).response.error, /empty/);
  session.emit("tool_call", { id: "c5", name: "mystery", args: {} });
  await tick();
  assert.match(session.responses.at(-1).response.error, /Unknown tool/);
  unsubscribe();
  await f.manager.end(call.id, "U_MINE", "test over");
});

test("a spoken task into an admin caller's /sudo thread is refused: nothing posted there, nothing queued or run", async () => {
  const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
  const { DELEGATED_SUDO_REFUSAL } = await import("../src/gateway/delegated-sudo.ts");
  const entry = await channel();
  await setUser("U_MINE", { isAdmin: true });
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  session.live();
  await setThreadSudo(entry.slug, "55.000001", true);
  session.emit("tool_call", { id: "s1", name: "run_task", args: { request: "Restart the database on the server" } });
  await until(() => session.responses.length, "the voice's answer");
  assert.deepEqual(session.responses[0], { id: "s1", name: "run_task", response: { error: DELEGATED_SUDO_REFUSAL }, scheduling: "WHEN_IDLE" });
  await tick(20);
  assert.deepEqual([f.inThread("C_WORK", "55.000001").length, f.runs.length], [0, 0]);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs").get().n, 0);
  await f.manager.end(call.id, "U_MINE", "test over");
});

test("where the chat system allows it, the spoken request is posted under the caller's own name and picture", async () => {
  await channel();
  const looked = [];
  const f = fixture({ persona: async (_client, userId, name) => { looked.push([userId, name]); return { username: "Tiberiu Socaci", iconUrl: "https://avatars.example/t_192.png" }; } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "What did the deploy say?" } });
  await tick(40);
  const request = f.posted.find((p) => p.persona);
  assert.ok(request, "the request carries the caller's persona");
  assert.equal(request.threadKey, "55.000001");
  const hubTs = f.hub("C_WORK").id;
  assert.equal(request.text, `🎙️ What did the deploy say?\n\n_↪ from <https://chat.example/C_WORK/${hubTs}|voice call>_`, "the message reads as the caller's own words, the icon shows it was spoken, the link leads to the call");
  assert.deepEqual(request.persona, { username: "Tiberiu Socaci", iconUrl: "https://avatars.example/t_192.png", userId: "U_MINE",
    fallbackText: `🎙️ *Tiberiu (voice call):* What did the deploy say?\n\n_↪ from <https://chat.example/C_WORK/${hubTs}|voice call>_` });
  assert.deepEqual(looked, [["U_MINE", "Tiberiu"]]);
  assert.equal(f.runs[0].authorId, "U_MINE", "the turn is still authored by the caller");
  assert.equal(f.delivered.length, 1, "the agent's answer is the bot's own reply below it");
  await f.manager.end(call.id, "U_MINE", "test over");
});

test("without a confirmed profile the request keeps the plain line that names the caller", async () => {
  await channel();
  const f = fixture({ persona: async () => null });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Status?" } });
  await tick(40);
  const request = f.posted.find((p) => p.threadKey === "55.000001" && /Status\?/.test(p.text));
  assert.match(request.text, /^🎙️ \*Tiberiu \(voice call\):\* Status\?\n\n_↪ from <https:\/\/chat\.example\/C_WORK\/[\d.]+\|voice call>_$/);
  assert.equal(request.persona, undefined);
  await f.manager.end(call.id, "U_MINE", "test over");
});

test("a task finishing after the call moved elsewhere is announced without its result, which check_tasks still returns", async () => {
  await channel(); await channel("C_SALES");
  // Task 1 finishes only once the call has left its conversation (released after the switch).
  let releaseFirst; const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let started = 0;
  const f = fixture({ runner: async () => { if (++started === 1) await firstGate; else await tick(30); return { content: "Pipeline summarized: revenue up 12%.", engine: "claude" }; } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_SALES", threadTs: "44.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Summarize" } });
  await until(() => started === 1, "task 1 to start");
  session.emit("tool_call", { id: "c2", name: "switch_conversation", args: { id: "C_WORK:55.000001" } });
  await until(() => session.responses.some((r) => r.id === "c2"), "the switch away");
  releaseFirst();
  await until(() => session.texts.some((t) => /^\[gateway\] Task 1 /.test(t)), "task 1's announcement");
  const notice = session.texts.at(-1);
  // The call began in this thread, so the task carries its title like any thread the call moved to.
  assert.match(notice, /^\[gateway\] Task 1 \("Summarize"\) in #c_sales — Pipeline review for Q4 has finished, but the call is no longer in that conversation\. Do NOT read its result now/);
  assert.doesNotMatch(notice, /revenue up 12%/, "the content stays out of the announcement");
  session.emit("tool_call", { id: "c3", name: "check_tasks", args: {} });
  await until(() => session.responses.some((r) => r.id === "c3"), "check_tasks");
  assert.match(session.responses.find((r) => r.id === "c3").response.tasks[0].summary, /revenue up 12%/);
  assert.match(session.options.systemInstruction, /a conversation the call has LEFT, do not read the result/);
  // Back in the thread the task ran in, a result is relayed in full.
  session.emit("tool_call", { id: "c4", name: "switch_conversation", args: { id: "C_SALES:44.000001" } });
  await until(() => session.responses.some((r) => r.id === "c4"), "the switch back");
  session.emit("tool_call", { id: "c5", name: "run_task", args: { request: "Summarize again" } });
  await until(() => session.texts.some((t) => /^\[gateway\] Task 2 /.test(t)), "task 2's result");
  assert.match(session.texts.at(-1), /^\[gateway\] Task 2 finished\. Result: Pipeline summarized: revenue up 12%/);
  await f.manager.end(call.id, "U_MINE");
});

test("a failed task is reported in the thread and to the voice without an answer being invented", async () => {
  await channel();
  const f = fixture({ runner: async () => { throw new Error("engine exploded"); } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Do the thing" } });
  await tick(30);
  assert.equal(f.delivered.length, 0);
  assert.match(f.inThread("C_WORK", "55.000001").at(-1).text, /could not run: engine exploded/);
  assert.match(f.inThread("C_WORK", f.hub("C_WORK").id).at(-1).text, /^⚠️ \*Task 1 did not finish\* — <[^>]+\|open>: engine exploded$/);
  assert.match(session.texts[0], /^\[gateway\] Task 1 failed: engine exploded/);
  await f.manager.end(call.id, "U_MINE");
});

test("hanging up stops the call's running task and its queued one, and leaves no durable request behind", async () => {
  await channel();
  getDb().exec("DELETE FROM active_runs");
  const signals = [];
  const f = fixture({ runner: async (args) => { signals.push(args.signal); await new Promise((resolve) => args.signal.addEventListener("abort", resolve, { once: true })); throw new Error("aborted"); } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "run_task", args: { request: "Long job" } });
  await tick(30);
  session.emit("tool_call", { id: "c2", name: "run_task", args: { request: "Second job" } });
  await tick(30);
  assert.equal(signals.length, 1, "the second request waits behind the first");
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs").get().n, 2);
  await f.manager.end(call.id, "U_MINE", "hung up");
  await tick(40);
  assert.equal(signals[0].aborted, true, "the running task was stopped");
  assert.equal(signals.length, 1, "the queued task never started");
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM active_runs").get().n, 0);
  assert.equal(f.delivered.length, 0);
});

// A stand-in for the gateway's local unmute listener (gateway/voice/unmute-listener.ts).
function fakeListeners() {
  const made = [];
  const createListener = (options) => { const listener = { options, chunks: [], closed: false, push(chunk) { this.chunks.push(chunk); }, close() { this.closed = true; } }; made.push(listener); return listener; };
  return { made, createListener };
}

test("saying only 'mute' mutes the call at the gateway: the voice hears nothing, the local listener hears the unmute phrase", async () => {
  await channel();
  const listeners = fakeListeners();
  const f = fixture({ listenerAvailable: () => true, createListener: listeners.createListener, muteUtteranceMs: 5 });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  assert.match(session.options.systemInstruction, /single word "Muted"/, "the voice is told the gateway mutes and it only acknowledges");
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  assert.equal(seen[0].muted, false);
  // A sentence that merely contains the word is a request, not a mute.
  session.emit("input_transcript", { text: "Mute the alerts " }); session.emit("input_transcript", { text: "in the sales channel" });
  await tick(20);
  assert.equal(seen.some((e) => e.type === "mute"), false);
  session.emit("input_transcript", { text: " Mute" }); session.emit("input_transcript", { text: "." });
  await tick(20);
  assert.deepEqual(seen.filter((e) => e.type === "mute"), [{ type: "mute", muted: true, listening: true, by: "voice" }]);
  assert.equal(listeners.made.length, 1);
  assert.ok(listeners.made[0].options.phrases.unmute.includes("unmute"));
  const before = session.audio.length;
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2, 3, 4])), false);
  assert.equal(session.audio.length, before, "while muted by voice nothing reaches the voice service");
  assert.equal(listeners.made[0].chunks.length, 1, "only the gateway's listener hears it");
  f.manager.subscribe(call.id, "U_MINE", (event) => { if (event.type === "state") assert.equal(event.muted, true, "a reconnecting panel learns it is muted"); });
  session.emit("input_transcript", { text: "Mute" });
  await tick(20);
  assert.equal(seen.filter((e) => e.type === "mute").length, 1, "a muted call does not mute again");
  listeners.made[0].options.onUnmute("Unmute.");
  assert.deepEqual(seen.filter((e) => e.type === "mute").at(-1), { type: "mute", muted: false, listening: false, by: "voice" });
  assert.equal(listeners.made[0].closed, true);
  assert.match(session.texts.at(-1), /^\[gateway\] The caller unmuted their microphone by voice/);
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([5, 6])), true);
  assert.equal(session.audio.length, before + 1, "audio flows to the voice again");
  // Muted again, the panel's Unmute button ends it without a spoken notice.
  session.emit("input_transcript", { text: "Okay, mute the microphone please." });
  await tick(20);
  assert.equal(listeners.made.length, 2);
  assert.throws(() => f.manager.unmute(call.id, "U_OTHER"), (e) => e.status === 404);
  const texts = session.texts.length;
  assert.deepEqual(f.manager.unmute(call.id, "U_MINE"), { muted: false, listening: false });
  assert.equal(seen.at(-1).by, "button"); assert.equal(listeners.made[1].closed, true); assert.equal(session.texts.length, texts);
  // A voice that passes the phrase on as a task anyway: muted by the gateway, nothing dispatched.
  session.emit("tool_call", { id: "m1", name: "run_task", args: { request: "Mute." } });
  await tick(20);
  assert.equal(f.runs.length, 0, "a mute phrase is never a task for the agent");
  assert.equal(session.responses.at(-1).response.muted, true);
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  assert.equal(listeners.made[2].closed, true, "hanging up stops the listener");
  assert.deepEqual(f.logs.filter(([name]) => /voice_call_(un)?muted/.test(name)).map(([name, data]) => [name, data.by]), [["voice_call_muted", "voice"], ["voice_call_unmuted", "voice"], ["voice_call_muted", "voice"], ["voice_call_unmuted", "button"], ["voice_call_muted", "voice"]]);
});

test("without the local listener a voice mute still mutes and only the button lifts it; turned off, 'mute' is just speech", async () => {
  await channel();
  const listeners = fakeListeners();
  const f = fixture({ listenerAvailable: () => false, createListener: listeners.createListener, muteUtteranceMs: 5 });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  session.emit("input_transcript", { text: "Oprește microfonul." });
  await tick(20);
  assert.deepEqual(seen.at(-1), { type: "mute", muted: true, listening: false, by: "voice" });
  assert.equal(listeners.made.length, 0);
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2])), false);
  assert.equal(session.audio.length, 0);
  f.manager.unmute(call.id, "U_MINE");
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2])), true);
  await f.manager.end(call.id, "U_MINE");

  await setUser("U_MINE", { voicePreferences: { voiceCommands: false } });
  const off = fixture({ listenerAvailable: () => true, createListener: listeners.createListener, muteUtteranceMs: 5 });
  const second = await off.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: off.client });
  const voice = FakeSession.instances[0]; voice.live();
  assert.doesNotMatch(voice.options.systemInstruction, /"Muted"/);
  const events = [];
  off.manager.subscribe(second.id, "U_MINE", (event) => events.push(event));
  voice.emit("input_transcript", { text: "Mute." });
  await tick(20);
  assert.equal(events.some((e) => e.type === "mute"), false);
  assert.equal(off.manager.audio(second.id, "U_MINE", Buffer.from([1, 2])), true);
  await off.manager.end(second.id, "U_MINE");
  await setUser("U_MINE", { voicePreferences: {} });
});

test("the ChatGPT voice is told about muting by voice too", () => {
  assert.match(buildChatgptInstruction({ callerName: "Tiberiu" }), /single word "Muted"/);
  assert.doesNotMatch(buildChatgptInstruction({ callerName: "Tiberiu", preferences: { voiceCommands: false } }), /"Muted"/);
});

test("transcript, audio, hang-up summary and accounting", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0];
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  assert.throws(() => f.manager.subscribe(call.id, "U_OTHER", () => {}), (e) => e.status === 404);
  assert.throws(() => f.manager.audio(call.id, "U_OTHER", Buffer.from([1])), (e) => e.status === 404);
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2])), false, "audio before the voice is ready is dropped");
  session.live();
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.from([1, 2])), true);
  assert.equal(session.audio.length, 1);
  session.emit("audio", Buffer.from([9, 9]));
  assert.deepEqual(seen.at(-1), { type: "audio", data: Buffer.from([9, 9]).toString("base64") });
  session.emit("input_transcript", { text: "Hello " }); session.emit("input_transcript", { text: "agent" });
  session.emit("output_transcript", { text: "Hi Tiberiu" }); session.emit("turn_complete");
  session.emit("interrupted");
  session.emit("input_transcript", { text: "Wait" });
  session.emit("usage", { delta: { audioIn: 1000, textIn: 100, audioOut: 500, textOut: 50 } });
  assert.deepEqual(seen.filter((e) => e.type === "transcript").map((e) => [e.who, e.text]), [["caller", "Hello "], ["caller", "Hello agent"], ["agent", "Hi Tiberiu"], ["caller", "Wait"]]);
  assert.equal(await f.manager.end(call.id, "U_OTHER"), false, "only the caller hangs up");
  assert.equal(await f.manager.end(call.id, "U_MINE", "the caller hung up"), true);
  assert.equal(await f.manager.end(call.id, "U_MINE"), false);
  assert.equal(session.closed, true);
  assert.equal(seen.at(-1).type, "ended"); assert.equal(seen.at(-1).reason, "the caller hung up");
  const summary = f.record().find((p) => /Voice call ended/.test(p.text));
  assert.match(summary.text, /Voice call ended.*1 min · 0 tasks · ~\$0\.0093 voice/);
  assert.match(f.record().at(-1).text, /^🗣️ \*Transcript\*\n> \*Tiberiu:\* Hello agent\n> \*Agent:\* Hi Tiberiu\n> \*Tiberiu:\* Wait$/);
  assert.match(f.inThread("C_WORK", f.hub("C_WORK").id)[0].text, /> \*Tiberiu:\* Hello agent\n> \*Agent:\* Hi Tiberiu\n> \*Tiberiu:\* Wait/, "the channel's hub has what was said there");
  const usage = f.records.find((r) => r.engine === VOICE_ENGINE);
  assert.equal(usage.taskKind, "voice-call"); assert.equal(usage.model, "gemini-3.8-live"); assert.equal(usage.authorId, "U_MINE");
  assert.deepEqual(usage.result.usage, { input_tokens: 1100, output_tokens: 550 });
  assert.equal(usage.result.costUSD, 0.0093);
  assert.match(f.memories[0].text, /worked in #c_work$/);
  assert.ok(f.logs.some(([name]) => name === "voice_call_ended"));
});

test("end_call hangs up after a short goodbye, and a dead voice connection ends the call with its reason", async () => {
  await channel();
  const f = fixture();
  const first = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "c1", name: "end_call", args: {} });
  assert.deepEqual(session.responses[0].response, { status: "ending" });
  assert.equal(f.manager.get(first.id)?.status, "live");
  await tick(25);
  assert.equal(f.manager.get(first.id), null);
  await setUser("U_OTHER", { approved: true, name: "Other" });
  const second = await f.manager.start({ ownerId: "U_OTHER", channelId: "C_WORK", client: f.client });
  const seen = [];
  f.manager.subscribe(second.id, "U_OTHER", (event) => seen.push(event));
  FakeSession.instances[1].emit("closed", { reason: "quota exceeded" });
  await tick(10);
  assert.equal(f.manager.get(second.id), null);
  assert.match(seen.at(-1).reason, /voice service closed the connection \(quota exceeded\)/);
  const third = await f.manager.start({ ownerId: "U_OTHER", channelId: "C_WORK", client: f.client });
  await f.manager.endAll("shutdown");
  assert.equal(f.manager.get(third.id), null); assert.equal(f.manager.size(), 0);
});

test("the call memory line goes to the caller's own DM folder only", async () => {
  const { createCallManager: make } = await import("../src/gateway/voice/calls.js");
  void make;
  const path = await import("node:path"), fs = await import("node:fs");
  const { effectiveWorkDir } = await import("../src/gateway/folders.js");
  await upsertChannelEntry("D_MINE", { name: "dm", type: "im", isDM: true });
  const dm = await getChannelEntry("D_MINE");
  await saveChannelMeta(dm.slug, { isDM: true, dmUserId: "U_MINE", memory: true });
  await upsertChannelEntry("D_OTHER", { name: "dm", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_OTHER")).slug, { isDM: true, dmUserId: "U_OTHER", memory: true });
  const { getChannelMeta } = await import("../src/config/store.js");
  const cwd = effectiveWorkDir(dm.slug, await getChannelMeta(dm.slug));
  fs.mkdirSync(cwd, { recursive: true });
  await channel();
  const f = fixture({ saveMemory: undefined });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  FakeSession.instances[0].live();
  await f.manager.end(call.id, "U_MINE");
  const memory = fs.readFileSync(path.join(cwd, "MEMORY.md"), "utf8");
  assert.match(memory, /Voice call on \d{4}-\d{2}-\d{2} \(1 min\): worked in #c_work/);
  assert.equal(fs.existsSync(path.join(effectiveWorkDir((await getChannelEntry("D_OTHER")).slug, {}), "MEMORY.md")), false);
  assert.ok(f.logs.some(([name, data]) => name === "voice_call_ended" && data.memorySaved === true));
});

// ── Browser routes and the Slack button ─────────────────────────────────────────
async function webFixture(t, { manager, ui } = {}) {
  let base;
  const started = [], audio = [], ended = [], suspended = [], listeners = new Map();
  const calls = manager || {
    available: () => true,
    start: async (args) => { started.push(args); return { id: "call-1", threadTs: args.threadTs || "100.000100", channelName: args.channelId ? "#c_work" : "", callerName: "Tiberiu", model: "gemini-3.8-live", bound: args.channelId ? { channelId: args.channelId, channelName: "#c_work", threadTs: args.threadTs || "100.000100", title: "" } : null }; },
    subscribe: (id, ownerId, listener) => { if (id !== "call-1" || ownerId !== "U_MINE") throw Object.assign(new Error("no"), { status: 404 }); listeners.set(id, listener); listener({ type: "state", status: "live", transcript: [], tasks: [], bound: null }); return () => listeners.delete(id); },
    audio: (id, ownerId, chunk) => { if (ownerId !== "U_MINE") throw Object.assign(new Error("no"), { status: 404 }); audio.push(chunk.length); return true; },
    end: async (id, ownerId, reason) => { ended.push([id, ownerId, reason]); listeners.get(id)?.({ type: "ended", reason }); return true; },
  };
  const client = { auth: { test: async () => ({ user_id: "B_GATEWAY" }) }, chat: { postEphemeral: async () => ({}), postMessage: async () => ({ ts: "1.1" }) },
    conversations: { replies: async () => ({ messages: [] }), members: async () => ({ members: ["U_MINE"] }) }, users: { info: async () => ({ user: { profile: { display_name: "Atlas" } } }) } };
  const app = express();
  app.use("/activity", createActivityRouter({ getClient: () => client, getTeamId: () => "T_WORK", getBaseUrl: () => base, getBotIdentity: () => ({ userId: "B_GATEWAY", handle: "atlas" }), calls, voiceAvailable: () => true, pollMs: 20,
    snapshot: async () => ({ rows: ROWS, total: ROWS.length }), ...(ui ? { ui } : {}) }));
  const server = await new Promise((resolve) => { const listener = app.listen(0, "127.0.0.1", () => resolve(listener)); });
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { resetActivityStateForTests(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const request = (url, init = {}) => fetch(base + url, { ...init, redirect: "manual" });
  const login = async (next = "") => {
    const launch = createActivityGrantUrl({ baseUrl: base, ownerId: "U_MINE", teamId: "T_WORK", next });
    const response = await request("/activity/exchange", { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(launch).hash.slice(1) }) });
    assert.equal(response.status, 200);
    const { url } = await response.json(), cookie = response.headers.get("set-cookie").split(";")[0];
    const sessionBase = url.replace(/\?.*$/, "");
    const page = await request(sessionBase, { headers: { cookie } });
    const csrf = /"csrf":"([A-Za-z0-9_-]+)"/.exec(await page.text())?.[1];
    return { url, sessionBase, cookie, csrf, headers: { cookie, Origin: base, "X-CG-CSRF": csrf } };
  };
  return { base, client, request, login, started, audio, ended, suspended, listeners, calls };
}

// The server-rendered dashboard and its inline call overlay answer a release that lacks the
// release's own Activity page (ui/activity/pages/activity.ts and ui/activity/call-overlay.ts, tested
// in activity-feed-parity-browser.test.ts and call-overlay-ui-browser.test.ts).
const legacyUi = async () => (await import("./ui-browser-fixture.ts")).releaseStore({ omit: ["activity"] });

test("a launch may carry the call destination, and the dashboard serves the overlay, its worklet and the auto-open target", async (t) => {
  await channel();
  const f = await webFixture(t, { ui: await legacyUi() });
  assert.equal(activityCallPath("C_WORK", "100.000001"), "?call=C_WORK&thread=100.000001");
  assert.equal(activityCallPath("C_WORK"), "?call=C_WORK");
  assert.equal(activityCallPath("../etc", "1.1"), "");
  assert.equal(createActivityGrantUrl({ baseUrl: f.base, ownerId: "U_MINE", teamId: "T_WORK", next: "/settings" }), "", "only the call overlay may be a launch destination");
  assert.equal(createActivityGrantUrl({ baseUrl: f.base, ownerId: "U_MINE", teamId: "T_WORK", next: "https://evil.example/" }), "");
  const s = await f.login("?call=C_WORK&thread=100.000001");
  assert.match(s.url, /^\/activity\/[A-Za-z0-9_-]{16}\?call=C_WORK&thread=100\.000001$/);
  const page = await f.request(s.url, { headers: { cookie: s.cookie } });
  assert.equal(page.status, 200);
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9_-]+' 'self'/, "the dashboard admits the same-origin AudioWorklet module");
  const html = await page.text();
  assert.match(html, /id="call-overlay"/); assert.match(html, /id="call-agent"/); assert.match(html, /"voiceCalls":true/);
  // Phone behaviour kept in the overlay: the screen wake lock and a pagehide beacon that only
  // suspends. The audio path is the plain AudioContext player (fixed-rate contexts, 20 ms lead,
  // straight to the destination): the media-element and jitter-buffer variants were rolled back.
  assert.match(html, /wakeLock\.request\("screen"\)/);
  // The page-hide notice is a keepalive fetch carrying the CSRF header; the token is never put
  // in a URL (security review 2026-12-05, recommendation 19).
  assert.match(html, /\/end\?grace=1", \{ method: "POST", credentials: "same-origin", keepalive: true, headers: \{ \.\.\.headers,/);
  assert.doesNotMatch(html, /sendBeacon|[?&]csrf=/);
  assert.match(html, /new AudioContext\(\{ sampleRate: outputRate \}\)/);
  assert.match(html, /Math\.max\(player\.currentTime \+ 0\.02, playhead\)/);
  assert.match(html, /source\.connect\(player\.destination\)/);
  // The rolled-back silent keep-alive track is named by its own parts (its audio element and its
  // silence file); `keepalive: true` on the page-hide request above is a fetch option, not audio.
  assert.doesNotMatch(html, /createMediaStreamDestination|data-call="keepalive"|silencePath|call-silence|JITTER_S|watchAudioRoute|devicechange|mediaSession/);
  assert.doesNotMatch(csp, /media-src/);
  assert.match(html, /"callTarget":\{"channelId":"C_WORK","threadTs":"100.000001"\}/);
  assert.match(html, /"callAgent":"Atlas"/);
  assert.match(html, /registerProcessor|callOverlayBrowser|data-call="start"/);
  const plain = await (await f.request(s.sessionBase, { headers: { cookie: s.cookie } })).text();
  assert.match(plain, /"callTarget":null/);
  assert.match(await (await f.request(`${s.sessionBase}?call=bad!`, { headers: { cookie: s.cookie } })).text(), /"callTarget":null/, "a malformed target is ignored, never echoed");
  const settings = await f.request(`${s.sessionBase}/settings`, { headers: { cookie: s.cookie } });
  // The legacy page's nonce, or the release page's path, and never the worklet's 'self'.
  assert.match(settings.headers.get("content-security-policy"), /script-src (?:'nonce-[A-Za-z0-9_-]+'|\S+\/ui\/[0-9a-f]{64}\/); /, "only the Activity view carries the worklet allowance");
  assert.doesNotMatch(await settings.text(), /id="call-overlay"/);
  const worklet = await f.request(CALL_WORKLET_PATH);
  assert.equal(worklet.status, 200); assert.match(worklet.headers.get("content-type"), /javascript/);
  assert.match(await worklet.text(), /registerProcessor\("cg-capture"/);
  // Older standalone-page links land on the dashboard with the overlay.
  const legacy = await f.request(`${s.sessionBase}/call?channel=C_WORK&thread=100.000001`, { headers: { cookie: s.cookie } });
  assert.equal(legacy.status, 303); assert.equal(legacy.headers.get("location"), `${s.sessionBase}?call=C_WORK&thread=100.000001`);
  assert.equal((await f.request(`${s.sessionBase}/call?channel=bad!`, { headers: { cookie: s.cookie } })).status, 400);
  assert.equal((await f.request(`${s.sessionBase}/call?channel=C_WORK`)).status, 401, "no session, no redirect");
});

test("the call routes start (bound or not), stream, relay audio and end a call for the session owner only", async (t) => {
  await channel();
  const f = await webFixture(t);
  const s = await f.login();
  const noCsrf = await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { cookie: s.cookie, Origin: f.base, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: "C_WORK" }) });
  assert.equal(noCsrf.status, 403);
  const bad = await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: "nope!" }) });
  assert.equal(bad.status, 400);
  const orphan = await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ threadTs: "1.1" }) });
  assert.equal(orphan.status, 400, "a thread without its conversation is malformed");
  const unbound = await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(unbound.status, 200);
  assert.equal((await unbound.json()).bound, null);
  assert.equal(f.started[0].channelId, ""); assert.equal(f.started[0].threadTs, "");
  const start = await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: "C_WORK", threadTs: "100.000001" }) });
  assert.equal(start.status, 200);
  const started = await start.json();
  assert.equal(started.id, "call-1"); assert.deepEqual(started.bound, { channelId: "C_WORK", channelName: "#c_work", threadTs: "100.000001", title: "" });
  assert.equal(f.started[1].ownerId, "U_MINE"); assert.equal(f.started[1].teamId, "T_WORK"); assert.equal(f.started[1].botUserId, "B_GATEWAY");
  const events = await f.request(`${s.sessionBase}/call/call-1/events`, { headers: { cookie: s.cookie } });
  assert.equal(events.status, 200); assert.match(events.headers.get("content-type"), /text\/event-stream/);
  const reader = events.body.getReader(), decoder = new TextDecoder();
  let text = "";
  while (!text.includes('"type":"state"')) { const { value, done } = await reader.read(); if (done) break; text += decoder.decode(value); }
  assert.match(text, /data: \{"type":"state","status":"live"/);
  const pcm = Buffer.alloc(3200, 7);
  const audio = await f.request(`${s.sessionBase}/call/call-1/audio`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/octet-stream" }, body: pcm });
  assert.deepEqual(await audio.json(), { ok: true, accepted: true });
  assert.deepEqual(f.audio, [3200]);
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/audio`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/octet-stream" } })).status, 400);
  // The Unmute button on a call muted by voice; this fixture's manager cannot, so it is refused.
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/unmute`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" })).status, 404);
  f.calls.unmute = (id, ownerId) => { if (id !== "call-1" || ownerId !== "U_MINE") throw Object.assign(new Error("no"), { status: 404 }); return { muted: false, listening: false }; };
  assert.deepEqual(await (await f.request(`${s.sessionBase}/call/call-1/unmute`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" })).json(), { ok: true, muted: false, listening: false });
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/unmute`, { method: "POST", headers: { cookie: s.cookie, Origin: f.base, "Content-Type": "application/json" }, body: "{}" })).status, 403, "unmute needs the CSRF token");
  assert.equal((await f.request(`${s.sessionBase}/call/call-9/unmute`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" })).status, 404);
  delete f.calls.unmute;
  assert.equal((await f.request(`${s.sessionBase}/call/call-9/events`, { headers: { cookie: s.cookie } })).status, 404);
  // The pagehide beacon only suspends when the manager can; this fixture cannot, so it hangs up.
  f.calls.suspend = (id, ownerId) => { f.suspended.push([id, ownerId]); return true; };
  // The token in the query string is not a token: only the header is read (recommendation 19).
  for (const query of [`?csrf=${s.csrf}&grace=1`, `?csrf=${s.csrf}`]) {
    assert.equal((await f.request(`${s.sessionBase}/call/call-1/end${query}`, { method: "POST", headers: { cookie: s.cookie, Origin: f.base } })).status, 403, `${query.replace(s.csrf, "<token>")} is refused`);
  }
  assert.deepEqual(f.suspended, []); assert.deepEqual(f.ended, []);
  const grace = await f.request(`${s.sessionBase}/call/call-1/end?grace=1`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual(await grace.json(), { ok: true });
  assert.deepEqual(f.suspended, [["call-1", "U_MINE"]]); assert.deepEqual(f.ended, []);
  delete f.calls.suspend;
  assert.deepEqual(await (await f.request(`${s.sessionBase}/call/call-1/end?grace=1`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" })).json(), { ok: true });
  assert.deepEqual(f.ended, [["call-1", "U_MINE", "the caller hung up"]]);
  f.ended.length = 0;
  const end = await f.request(`${s.sessionBase}/call/call-1/end`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual(await end.json(), { ok: true });
  assert.deepEqual(f.ended, [["call-1", "U_MINE", "the caller hung up"]]);
  while (!text.includes('"type":"ended"')) { const { value, done } = await reader.read(); if (done) break; text += decoder.decode(value); }
  assert.match(text, /"type":"ended","reason":"the caller hung up"/);
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/end`, { method: "POST", headers: { cookie: s.cookie, Origin: f.base } })).status, 403, "hang-up needs the CSRF token");
});

test("the reply menu grows a Call button only while voice calls are configured, and its click mints a private launch to the overlay", async (t) => {
  await channel();
  assert.deepEqual(menuButtons({ channel: "C_WORK", threadTs: "1.2", authorId: "U_MINE" }).map((b) => b.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  saveSettings({ voiceCallsEnabled: true, geminiApiKey: "AIzaTestKey_0123456789abc" });
  t.after(() => saveSettings({ voiceCallsEnabled: false, geminiApiKey: "" }));
  const buttons = menuButtons({ channel: "C_WORK", threadTs: "100.000002", authorId: "U_OTHER" });
  assert.deepEqual(buttons.map((b) => b.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard", "📞 Call"]);
  const button = buttons.at(-1);
  assert.equal(button.action_id, REPLY_CALL_ACTION_ID);
  assert.deepEqual(JSON.parse(button.value), { o: "open", c: "C_WORK", t: "100.000002", u: "U_OTHER" });
  const f = await webFixture(t);
  const sent = [];
  f.client.chat.postEphemeral = async (payload) => { sent.push(payload); };
  f.client.chat.postMessage = async () => assert.fail("a launch credential must never be public");
  const click = (user, overrides = {}) => handleReplyCallAction({ ack: async () => {}, client: f.client,
    body: { user: { id: user }, channel: { id: "C_WORK" }, team: { id: "T_WORK" } }, action: button }, { teamId: "T_WORK", baseUrl: f.base, ...overrides });
  await click("U_MINE");
  const post = sent.at(-1);
  assert.equal(post.user, "U_MINE"); assert.equal(post.thread_ts, "100.000002");
  const url = post.blocks[1].elements[0].url;
  assert.match(url, /\/activity\/open#[A-Za-z0-9_-]{43}$/);
  const response = await f.request("/activity/exchange", { method: "POST", headers: { Origin: f.base, "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(url).hash.slice(1) }) });
  assert.equal(response.status, 200);
  assert.match((await response.json()).url, /^\/activity\/[A-Za-z0-9_-]{16}\?call=C_WORK&thread=100\.000002$/);
  await click("U_NOPE");
  assert.match(sent.at(-1).text, /not authorized/); assert.equal(sent.at(-1).blocks, undefined);
  await click("U_MINE", { available: () => false });
  assert.match(sent.at(-1).text, /not enabled/);
  await click("U_MINE", { baseUrl: "" });
  assert.match(sent.at(-1).text, /Public URL/);
  await handleReplyCallAction({ ack: async () => {}, client: f.client, body: { user: { id: "U_MINE" }, channel: { id: "C_ELSE" }, team: { id: "T_WORK" } }, action: button }, { teamId: "T_WORK", baseUrl: f.base });
  assert.match(sent.at(-1).text, /unavailable/);
});

test("dashboard switches keep the voice session and reauthorize the caller and destination", async (t) => {
  await channel(); await channel("C_SALES"); await channel("C_PRIVATE", { access: "admins" });
  const f = fixture(); t.after(() => f.manager.endAll());
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0];
  await assert.rejects(f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES", threadTs: "44.000001" }), { status: 409 });
  session.live(); session.emit("input_transcript", { text: "First conversation" });
  await assert.rejects(f.manager.switchConversation(call.id, "U_NOPE", { channelId: "C_SALES", threadTs: "44.000001" }), { status: 404 });
  await assert.rejects(f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_PRIVATE", threadTs: "1.1" }), { status: 403 });
  assert.equal(f.manager.get(call.id).bound.channelId, "C_WORK");
  const switched = await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES", threadTs: "44.000001" });
  assert.equal(switched.id, call.id); assert.equal(switched.bound.title, "Pipeline review for Q4");
  assert.equal(session.closed, false); assert.equal(FakeSession.instances.length, 1);
  assert.match(session.texts.at(-1), /now in #c_sales, thread 44.000001/);
  assert.match(session.texts.at(-1), /Earlier message/);
  const segment = f.inThread("C_WORK", f.hub("C_WORK").id).find((p) => /What was said/.test(p.text));
  assert.match(segment.text, /First conversation/);
  assert.equal(f.inThread("C_WORK", "55.000001").length, 0);
  const count = f.posted.length;
  assert.equal((await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES", threadTs: "44.000001" })).switched, false);
  assert.equal(f.posted.length, count);
  session.emit("tool_call", { id: "task", name: "run_task", args: { request: "Reply MOVED_OK" } });
  await tick(40);
  assert.equal(f.runs[0].channelId, "C_SALES"); assert.equal(f.runs[0].threadKey, "44.000001");
  assert.equal(f.runs[0].authorId, "U_MINE");
  await setUser("U_MINE", { approved: false });
  await assert.rejects(f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_WORK", threadTs: "55.000001" }), { status: 403 });
});

test("the dashboard switch route requires session, CSRF, owner and an authorized destination", async (t) => {
  await channel(); await channel("C_SALES"); await channel("C_PRIVATE", { access: "admins" });
  const managerFixture = fixture(); t.after(() => managerFixture.manager.endAll());
  const f = await webFixture(t, { manager: managerFixture.manager });
  const s = await f.login();
  const call = await managerFixture.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  FakeSession.instances[0].live();
  const path = `${s.sessionBase}/call/${call.id}/switch`;
  const options = { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: "C_SALES", threadTs: "44.000001" }) };
  assert.equal((await f.request(path, { ...options, headers: { Origin: f.base, "Content-Type": "application/json" } })).status, 401);
  assert.equal((await f.request(path, { ...options, headers: { cookie: s.cookie, Origin: f.base, "Content-Type": "application/json" } })).status, 403);
  for (const body of [{}, { channelId: "bad!" }, { channelId: "C_SALES", threadTs: "bad" }]) assert.equal((await f.request(path, { ...options, body: JSON.stringify(body) })).status, 400);
  assert.equal((await f.request(`${s.sessionBase}/call/foreign/switch`, options)).status, 404);
  assert.equal((await f.request(path, { ...options, body: JSON.stringify({ channelId: "C_PRIVATE", threadTs: "1.1" }) })).status, 403);
  const moved = await f.request(path, options);
  assert.equal(moved.status, 200); assert.equal((await moved.json()).bound.threadTs, "44.000001");
});

test("Activity keeps a call in a docked side panel the header Call button shows and hides, switches it from a row and keeps transcript and controls", { skip: !process.env.CG_BROWSER_MODULE, timeout: 40_000 }, async (t) => {
  await channel(); await channel("C_SALES");
  const managerFixture = fixture(); t.after(() => managerFixture.manager.endAll());
  // The server-rendered page's own call panel; the release page's is covered by call-overlay-ui-browser.
  const f = await webFixture(t, { manager: managerFixture.manager, ui: await legacyUi() });
  const { chromium } = await import(process.env.CG_BROWSER_MODULE);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CG_BROWSER_EXECUTABLE,
    args: ["--no-sandbox", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
  const errors = []; page.on("pageerror", e => errors.push(e.message));
  await page.goto(createActivityGrantUrl({ baseUrl: f.base, ownerId: "U_MINE", teamId: "T_WORK" }));
  const panel = page.locator("#call-overlay"), top = page.locator("#call-agent"), hide = page.getByRole("button", { name: "Hide call panel", exact: true });
  assert.equal(await top.textContent(), "📞 Call");
  await page.locator('a.call-link[data-channel-id="C_WORK"][data-thread-ts="55.000001"]').click();
  // A docked panel, never a modal: no dialog role, no backdrop, and the dashboard narrows beside it.
  assert.equal(await page.locator('[role="dialog"]').count(), 0);
  assert.equal(await top.getAttribute("aria-pressed"), "true");
  const docked = await page.evaluate(() => ({ pad: parseFloat(globalThis.getComputedStyle(globalThis.document.body).paddingRight), width: globalThis.document.querySelector("#call-overlay").getBoundingClientRect().width }));
  assert.ok(docked.pad > 300 && Math.abs(docked.pad - docked.width) < 2, JSON.stringify(docked));
  await page.getByRole("button", { name: "Start call", exact: true }).click();
  await page.getByRole("button", { name: "Hang up", exact: true }).waitFor();
  const session = FakeSession.instances[0]; session.live();
  session.emit("input_transcript", { text: "Keep this transcript" });
  await page.getByText("Keep this transcript", { exact: true }).waitFor();
  // A burst of 60 reply chunks (about 1.2 s of 24 kHz PCM arriving at once) and an interruption
  // must play through without a page error.
  for (let i = 0; i < 60; i++) session.emit("audio", Buffer.alloc(960, i % 2 ? 0x10 : 0xf0));
  session.emit("interrupted");
  for (let i = 0; i < 5; i++) session.emit("audio", Buffer.alloc(960, 0x20));
  await page.waitForTimeout(300);
  await page.waitForFunction(() => globalThis.document.querySelector("#call-agent").dataset.live === "");
  await page.getByRole("button", { name: "Mute", exact: true }).click();
  await hide.click();
  assert.equal(await panel.isVisible(), false); assert.equal(session.closed, false, "hiding the panel keeps the call");
  assert.match(await top.getAttribute("aria-label"), /In a call \(muted\).*show the transcript/);
  assert.match(await top.textContent(), /🔇 In call \d\d:\d\d/);
  assert.equal(await page.evaluate(() => parseFloat(globalThis.getComputedStyle(globalThis.document.body).paddingRight)), 0);
  // The dashboard stays usable, and a row's call action switches the hidden call in place.
  await page.locator("#search").fill("Pipeline");
  await page.locator('a.call-link[data-channel-id="C_SALES"]').click();
  await page.waitForFunction(() => globalThis.document.querySelector('[data-call="binding"]').textContent.includes("Pipeline review"));
  assert.equal(await panel.isVisible(), false);
  assert.equal(FakeSession.instances.length, 1); assert.equal(session.closed, false);
  assert.match(session.texts.at(-1), /now in #c_sales/);
  await page.waitForFunction(() => /In call (?!00:00)/.test(globalThis.document.querySelector("#call-agent").textContent));
  await top.click();
  assert.equal(await panel.isVisible(), true); assert.equal(await top.getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByText("Keep this transcript", { exact: true }).isVisible(), true);
  assert.equal(await page.getByRole("button", { name: "Unmute", exact: true }).getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Hang up", exact: true }).focus(); await page.keyboard.press("Escape");
  assert.equal(await panel.isVisible(), false);
  // A denied switch reopens the panel with the error and retains the current call.
  await page.route("**/call/*/switch", route => route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ error: "Destination access denied" }) }));
  await page.locator("#search").fill("");
  await page.locator('a.call-link[data-channel-id="C_WORK"][data-thread-ts="55.000001"]').click();
  await page.getByText("Destination access denied", { exact: true }).waitFor();
  assert.equal(await panel.isVisible(), true);
  assert.match(await page.locator('[data-call="binding"]').textContent(), /Pipeline review/);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    const box = await panel.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 0.5 && box.height <= 850, JSON.stringify(box));
    assert.equal(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), true);
    await hide.click(); assert.equal(await top.isVisible(), true);
    await top.click(); assert.equal(await panel.isVisible(), true);
  }
  await page.getByRole("button", { name: "Hang up", exact: true }).click();
  await page.getByRole("button", { name: "Start call", exact: true }).waitFor();
  assert.equal(await top.textContent(), "📞 Call"); assert.equal(await top.getAttribute("data-live"), null);
  assert.equal(session.closed, true);
  assert.deepEqual(errors, []);
});

test("queued switches finish in order and a failed join preserves the current binding", async (t) => {
  await channel(); await channel("C_SALES"); await channel("C_PRIVATE", { access: "admins" });
  let release, entered;
  const joined = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const f = fixture({ readThread: async (_client, _channel, thread) => {
    if (thread === "44.000001") { entered(); await held; }
    return [];
  } });
  t.after(() => f.manager.endAll());
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("input_transcript", { text: "Said in work" }); session.emit("turn_complete");
  const first = f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES", threadTs: "44.000001" });
  await joined;
  const second = f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_WORK", threadTs: "33.000001" });
  assert.equal(f.manager.get(call.id).bound.threadTs, "55.000001");
  release(); await Promise.all([first, second]);
  assert.equal(f.manager.get(call.id).bound.threadTs, "33.000001");
  assert.deepEqual(f.logs.filter(([name]) => name === "voice_call_bound").map(([, data]) => data.threadTs), ["55.000001", "44.000001", "33.000001"]);
  assert.equal(f.posted.filter((p) => /What was said/.test(p.text)).length, 1, "the #c_work segment is posted once, into its hub");
  await assert.rejects(f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_PRIVATE", threadTs: "99.000001" }), { status: 403 });
  assert.equal(f.manager.get(call.id).bound.threadTs, "33.000001");
  await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_WORK", threadTs: "55.000001" });
  assert.equal(f.manager.get(call.id).bound.threadTs, "55.000001");
});

test("the caller's voice preferences and recent calls shape the prompt and the turn-taking", async () => {
  await channel();
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: { language: "Romanian", style: "thinking-partner", patience: "patient", instructions: "Call me Tibi.\nConfirm before production changes." } });
  const f = fixture({ loadHistory: async ({ ownerId }) => ownerId === "U_MINE" ? ["Voice call on 2026-11-13 (3 min): worked in #c_work \"Build the voice page\"", "Voice call on 2026-11-14 (1 min): worked in #c_sales"] : [] });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0];
  assert.equal(session.options.patience, "patient");
  const prompt = session.options.systemInstruction;
  assert.match(prompt, /uses you to think out loud\. Listen more than you talk/);
  assert.match(prompt, /Speak Romanian by default; if the caller switches language, follow them\./);
  assert.match(prompt, /The caller may pause mid-thought\. Wait for them to finish/);
  assert.match(prompt, /The caller's own instructions[^\n]*\nCall me Tibi\.\nConfirm before production changes\./);
  assert.match(prompt, /their recent calls[^\n]*\n- Voice call on 2026-11-13 \(3 min\): worked in #c_work "Build the voice page"\n- Voice call on 2026-11-14 \(1 min\): worked in #c_sales/);
  assert.doesNotMatch(prompt, /one to three sentences per reply/, "the brief style is replaced, not stacked");
  await f.manager.end(call.id, "U_MINE");
  // Defaults: brief, follow the caller's language, Gemini's own turn-taking, no history block.
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: {} });
  const plain = fixture();
  const second = await plain.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: plain.client });
  const defaults = FakeSession.instances.at(-1);
  assert.equal(defaults.options.patience, "normal");
  assert.match(defaults.options.systemInstruction, /one to three sentences per reply/);
  assert.match(defaults.options.systemInstruction, /Speak the language the caller uses\./);
  assert.doesNotMatch(defaults.options.systemInstruction, /own instructions|recent calls|pause mid-thought/);
  await plain.manager.end(second.id, "U_MINE");
  // The recent-call history comes from the caller's own DM folder and nobody else's.
  const path = await import("node:path"), fs = await import("node:fs");
  const { effectiveWorkDir } = await import("../src/gateway/folders.js");
  const { getChannelMeta } = await import("../src/config/store.js");
  await upsertChannelEntry("D_MINE", { name: "dm", type: "im", isDM: true });
  const dm = await getChannelEntry("D_MINE");
  await saveChannelMeta(dm.slug, { isDM: true, dmUserId: "U_MINE", memory: true });
  const cwd = effectiveWorkDir(dm.slug, await getChannelMeta(dm.slug));
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "MEMORY.md"), "# Memory\n\n## Project state\n- Something else entirely\n- Voice call on 2026-11-10 (2 min): worked in #old\n- Voice call on 2026-11-11 (2 min): worked in #a\n- Voice call on 2026-11-12 (2 min): worked in #b\n- Voice call on 2026-11-13 (2 min): worked in #c\n- Voice call on 2026-11-14 (2 min): worked in #d\n- Voice call on 2026-11-15 (2 min): worked in #e\n");
  const real = fixture({ loadHistory: undefined });
  const third = await real.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: real.client });
  const withHistory = FakeSession.instances.at(-1).options.systemInstruction;
  assert.match(withHistory, /- Voice call on 2026-11-11 \(2 min\): worked in #a\n[\s\S]*#e/);
  assert.doesNotMatch(withHistory, /#old|Something else entirely/, "at most the last five call lines, nothing else from memory");
  await real.manager.end(third.id, "U_MINE");
  await setUser("U_OTHER", { approved: true, name: "Other" });
  const other = fixture({ loadHistory: undefined });
  const fourth = await other.manager.start({ ownerId: "U_OTHER", channelId: "C_WORK", client: other.client });
  assert.doesNotMatch(FakeSession.instances.at(-1).options.systemInstruction, /Voice call on/, "another person's DM memory is never read");
  await other.manager.end(fourth.id, "U_OTHER");
});

test("voice conversation lists use readable DM labels without channel prefixes", async () => {
  const f = fixture({ snapshot: async () => ({ rows: [{ channel_id: "D12345678", thread_ts: "55.000001", title: "Private task", channelName: "Personal conversation with Alex Example", isDM: true, status: "idle", last_message_ms: 3000 }] }) });
  const started = await f.manager.start({ ownerId: "U_MINE", client: f.client });
  const session = FakeSession.instances[0];
  assert.match(session.options.systemInstruction, /Personal conversation with Alex Example/);
  assert.doesNotMatch(session.options.systemInstruction, /#Personal conversation/);
  assert.match(session.options.systemInstruction, /Never read conversation IDs aloud/);
  assert.equal(await f.manager.end(started.id, "U_MINE"), true);
});

test("asked for the caller's direct messages, the voice opens the caller's own DM at its top level and lists its threads", async () => {
  await channel();
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { access: "approved", isDM: true, dmUserId: "U_MINE" });
  const dmRow = { channel_id: "D_MINE", thread_ts: "77.000001", title: "Check my inbox", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 5_000 };
  const f = fixture({ snapshot: async () => ({ rows: [dmRow, ...ROWS] }) });
  // Slack confirms the DM's membership: the caller and the agent.
  f.client.conversations.members = async () => ({ ok: true, members: ["U_MINE", "U_BOT"] });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  assert.match(session.options.systemInstruction, /switch_conversation with channel "direct messages"/, "the voice is told how to reach the DM");
  session.live();
  session.emit("tool_call", { id: "d1", name: "list_conversations", args: { channel: "my direct messages" } });
  await tick();
  assert.deepEqual(session.responses.at(-1).response.conversations.map((c) => c.id), ["D_MINE:77.000001"]);
  session.emit("tool_call", { id: "d2", name: "switch_conversation", args: { channel: "direct messages" } });
  await until(() => session.responses.some((r) => r.id === "d2"), "the switch");
  const switched = session.responses.find((r) => r.id === "d2").response;
  assert.equal(switched.switched, true, JSON.stringify(switched)); assert.equal(switched.topLevel, true);
  assert.equal(f.manager.get(call.id).bound?.channelId ?? f.manager.get(call.id).channelId, "D_MINE");
  await f.manager.end(call.id, "U_MINE", "test");
});

test("bound in the caller's DM, \"what is in my direct messages\" is a list of the DM's threads, not a read of the current one", async () => {
  // VOICE-DM-01 (fire146): after "open my direct messages" and one task, both calls answered
  // "what is in my direct messages?" with the current thread's request and result. The current
  // conversation's spoken label is "your direct messages", so the voice is told, where it sees the
  // binding, that the question asks for list_conversations over the whole DM.
  const { DIRECT_MESSAGE_RULE, DM_BOUND_NOTE, TOOL_DECLARATIONS } = await import("../src/gateway/voice/calls.js");
  assert.match(DIRECT_MESSAGE_RULE, /asks what is in their direct messages[^.]*list_conversations with channel "direct messages"[^.]*even when the call is already in one of them/);
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "read_thread").description, /reads only that one thread[^.]*direct messages[^.]*list_conversations/);
  await channel();
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { access: "approved", isDM: true, dmUserId: "U_MINE" });
  const dmRows = [
    { channel_id: "D_MINE", thread_ts: "77.000001", title: "Check my inbox", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 5_000 },
    { channel_id: "D_MINE", thread_ts: "78.000001", title: "Plan the offsite", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 4_000 },
  ];
  const f = fixture({ snapshot: async () => ({ rows: [...dmRows, ...ROWS] }) });
  f.client.conversations.members = async () => ({ ok: true, members: ["U_MINE", "U_BOT"] });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  assert.ok(session.options.systemInstruction.includes(DIRECT_MESSAGE_RULE));
  session.live();
  session.emit("tool_call", { id: "s1", name: "switch_conversation", args: { channel: "direct messages" } });
  await until(() => session.responses.some((r) => r.id === "s1"), "the DM switch");
  const switched = session.responses.find((r) => r.id === "s1").response;
  assert.equal(switched.conversation, "your direct messages");
  assert.match(DM_BOUND_NOTE, /what is in their direct messages, call list_conversations with channel "direct messages"/);
  assert.equal(switched.directMessages, DM_BOUND_NOTE, "the binding itself says how to answer what is in the DM");
  session.emit("tool_call", { id: "l1", name: "list_conversations", args: { channel: "direct messages" } });
  await until(() => session.responses.some((r) => r.id === "l1"), "the DM list");
  const listed = session.responses.find((r) => r.id === "l1").response.conversations;
  assert.deepEqual(listed.map((c) => c.id), ["D_MINE:77.000001", "D_MINE:78.000001"]);
  assert.ok(listed.every((c) => c.channel === "Personal conversation with Tiberiu"), JSON.stringify(listed));
  // A channel binding carries no DM note.
  session.emit("tool_call", { id: "s2", name: "switch_conversation", args: { id: "C_WORK:55.000001" } });
  await until(() => session.responses.some((r) => r.id === "s2"), "the channel switch");
  assert.equal(session.responses.find((r) => r.id === "s2").response.directMessages, undefined);
  await f.manager.end(call.id, "U_MINE", "test");
});

test("completed calls persist caller-owned receipts with exact duration, voice cost, the threads visited and the call's hubs", async () => {
  await channel(); await channel("C_SALES");
  let time = Date.now();
  const f = fixture({ now: () => time });
  const { readCallHistory, listCallHistory } = await import("../src/gateway/voice/history.js");
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", teamId: "T_WORK", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("input_transcript", { text: "Discuss the quarterly plan" });
  session.emit("usage", { delta: { audioIn: 1000, textIn: 100, audioOut: 500, textOut: 50 } });
  time += 25_000;
  await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_SALES", threadTs: "44.000001" });
  time += 35_000;
  await f.manager.switchConversation(call.id, "U_MINE", { channelId: "C_WORK", threadTs: "55.000001" });
  time += 15_250;
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  const saved = readCallHistory(call.id, "U_MINE", "T_WORK");
  assert.equal(saved.durationMs, 75_250); assert.equal(saved.costUSD, 0.0093);
  assert.match(saved.summary, /Discuss the quarterly plan/);
  assert.equal(saved.threads.length, 3, "two threads visited and the call's hub in #c_work");
  assert.equal(saved.threads[0].durationMs, 40_250); assert.equal(saved.threads[1].durationMs, 35_000);
  assert.equal(saved.threads[0].messageTs, "");
  assert.deepEqual({ channelId: saved.threads[2].channelId, threadTs: saved.threads[2].threadTs, hub: saved.threads[2].hub }, { channelId: "C_WORK", threadTs: f.hub("C_WORK").id, hub: true });
  assert.equal(readCallHistory(call.id, "U_OTHER", "T_WORK"), null);
  assert.equal(readCallHistory(call.id, "U_MINE", "T_OTHER"), null);
  assert.ok(listCallHistory("U_MINE", "T_WORK").calls.some((row) => row.id === call.id));
  assert.equal(f.manager.get(call.id), null, "receipt survives disposal of the live call");
  assert.equal(await f.manager.end(call.id, "U_MINE"), false, "repeated hangup cannot duplicate a receipt");
});

test("a call started from a thread records that thread with its title, even when the call never moves", async () => {
  await channel();
  let time = Date.now();
  const f = fixture({ now: () => time });
  const { readCallHistory } = await import("../src/gateway/voice/history.js");
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", teamId: "T_WORK", client: f.client });
  assert.equal(f.manager.get(call.id).bound.title, "Build the voice page", "the bound thread carries its Activity title from the start");
  time += 12_000;
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  const saved = readCallHistory(call.id, "U_MINE", "T_WORK");
  assert.deepEqual({ threadTs: saved.threads[0].threadTs, title: saved.threads[0].title }, { threadTs: "55.000001", title: "Build the voice page" });
  // A thread that is not in the caller's own list keeps an empty title rather than a guessed one.
  const other = fixture({ now: () => time });
  const second = await other.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "77.000001", teamId: "T_WORK", client: other.client });
  assert.equal(other.manager.get(second.id).bound.title, "");
  await other.manager.end(second.id, "U_MINE");
});

test("an older thread keeps its title at the start of a call and on a switch, however many newer threads the caller owns", async () => {
  await channel();
  let time = Date.now();
  // 25 newer threads in the same channel push the caller's oldest thread past one page of the list.
  const newer = Array.from({ length: 25 }, (_, i) => ({ channel_id: "C_WORK", thread_ts: `${100 + i}.000001`, title: `Newer thread ${i + 1}`, channelName: "#c_work", status: "done", last_message_ms: 10_000 + i }));
  const oldest = { channel_id: "C_WORK", thread_ts: "11.000001", title: "Oldest owned thread", channelName: "#c_work", status: "done", last_message_ms: 500 };
  const f = fixture({ now: () => time, snapshot: async () => ({ rows: [...newer, oldest], total: newer.length + 1, unavailable: false }) });
  const { readCallHistory } = await import("../src/gateway/voice/history.js");
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "11.000001", teamId: "T_WORK", client: f.client });
  assert.equal(f.manager.get(call.id).bound.title, "Oldest owned thread", "the starting thread is looked up by its id, not found in the newest page");
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "s1", name: "switch_conversation", args: { id: "C_WORK:100.000001" } });
  await until(() => session.responses.some((r) => r.id === "s1"), "the first switch");
  session.emit("tool_call", { id: "s2", name: "switch_conversation", args: { id: "C_WORK:11.000001" } });
  await until(() => session.responses.some((r) => r.id === "s2"), "the switch back");
  assert.equal(f.manager.get(call.id).bound.title, "Oldest owned thread", "a switch to the same older thread names it the same way");
  time += 12_000;
  await f.manager.end(call.id, "U_MINE", "the caller hung up");
  const saved = readCallHistory(call.id, "U_MINE", "T_WORK");
  assert.deepEqual({ threadTs: saved.threads[0].threadTs, title: saved.threads[0].title }, { threadTs: "11.000001", title: "Oldest owned thread" }, "the saved receipt carries the title");
});

test("hangup duration excludes slow accounting and a failed summary post still saves history", async () => {
  await channel();
  let time = Date.now();
  const f = fixture({ now: () => time, record: async () => { time += 9000; },
    post: async (_client, args) => { if (/Voice call ended/.test(args.text)) throw new Error("post unavailable"); return { messageId: "100.000002" }; },
    directMessage: async () => ({ messageId: "900.000001", conversationId: "D_MINE" }) });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", teamId: "T_WORK", client: f.client });
  time += 20_000;
  await f.manager.end(call.id, "U_MINE");
  const { readCallHistory } = await import("../src/gateway/voice/history.js");
  const saved = readCallHistory(call.id, "U_MINE", "T_WORK");
  assert.equal(saved.durationMs, 20_000); assert.equal(saved.threads[0].durationMs, 20_000);
  assert.equal(saved.threads[0].messageTs, "");
  assert.ok(f.logs.some(([event, data]) => event === "voice_call_error" && data.stage === "summary"));
});

async function doneFixture(t, { owner = "U_MINE", type = "channel", ...managerOverrides } = {}) {
  const { indexSlackThread } = await import("../src/gateway/slack-threads.js");
  const entry = await channel("C_WORK", { type });
  const root = { ts: "55.000001", user: owner, text: "Closeable thread" };
  indexSlackThread({ channelId: "C_WORK", slug: entry.slug, root, agentEngaged: true });
  const f = fixture(managerOverrides);
  f.client.conversations.replies = async () => ({ messages: [root] });
  f.client.conversations.members = async () => ({ members: ["U_MINE"] });
  f.client.auth = { test: async () => ({ user_id: "B_VOICE_DONE" }) };
  f.markers = [];
  f.client.reactions = { add: async (args) => { f.markers.push(args); return { ok: true }; }, remove: async () => ({ ok: true }) };
  f.call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: root.ts, client: f.client });
  t.after(() => f.manager.end(f.call.id, "U_MINE"));
  f.session = FakeSession.instances[0]; f.session.live();
  f.root = root; f.entry = entry;
  return f;
}
async function completionResponse(f, id, args = { id: "C_WORK:55.000001" }) {
  f.session.emit("tool_call", { id, name: "mark_thread_done", args });
  for (let i = 0; i < 100; i++) {
    const response = f.session.responses.find((r) => r.id === id);
    if (response) return response.response;
    await tick(5);
  }
  assert.fail("completion tool did not respond");
}

test("voice completion uses the caller's existing Done state and keeps the call open without an engine task", async (t) => {
  const { getSlackThread, setSlackThreadDone } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t);
  const result = await completionResponse(f, "done1", { id: "C_WORK:55.000001", userId: "U_NOPE" });
  assert.equal(result.done, true); assert.equal(result.markerPending, false);
  assert.equal(result.id, "C_WORK:55.000001"); assert.equal(result.title, f.root.text);
  assert.ok(getSlackThread("C_WORK", f.root.ts).done_ms > 0);
  assert.ok(getDb().prepare("SELECT 1 FROM followup_done WHERE user_id='U_MINE' AND thread_key=?").get(`C_WORK::${f.root.ts}`));
  assert.equal(f.markers[0].timestamp, f.root.ts); assert.equal(f.markers[0].name, "white_check_mark");
  assert.equal(f.runs.length, 0); assert.equal(f.manager.size(), 1);
  assert.equal(f.logs.find(([name]) => name === "voice_thread_done")[1].ownerId, "U_MINE");
  const stamp = getSlackThread("C_WORK", f.root.ts).done_ms;
  const repeat = await completionResponse(f, "done2");
  assert.equal(repeat.alreadyDone, true);
  assert.match(repeat.note, /already.*done/i);
  assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, stamp, "already-done requests keep the saved watermark");
  setSlackThreadDone("C_WORK", f.root.ts, "U_MINE", false);
  f.session.responses = [];
  assert.equal((await completionResponse(f, "done1")).done, true, "redelivery returns the original receipt");
  assert.ok(getSlackThread("C_WORK", f.root.ts).done_ms < 0, "redelivery cannot re-close a reopened thread");
});

test("voice completion requires an exact current target and refuses another starter even for an admin", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t, { owner: "U_OTHER" });
  await setUser("U_MINE", { isAdmin: true });
  assert.match((await completionResponse(f, "foreign")).error, /starter/);
  for (const [id, target] of [["wrong", "C_OTHER:55.000001"], ["missing", undefined], ["malformed", 55]]) {
    assert.match((await completionResponse(f, id, { id: target })).error, /exact current thread/);
  }
  assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, 0);
  assert.equal(f.markers.length, 0);
  const top = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances.at(-1); session.live();
  const topFixture = { session };
  assert.match((await completionResponse(topFixture, "top", { id: "C_WORK:55.000001" })).error, /exact current thread/);
  await f.manager.end(top.id, "U_MINE");
});

test("voice completion tells the starter to wait while the thread has live work", async (t) => {
  const f = await doneFixture(t);
  getDb().prepare("INSERT INTO bg_jobs(id,data) VALUES(?,?)").run("voice-done-job", JSON.stringify({ channelId: "C_WORK", threadKey: f.root.ts }));
  t.after(() => getDb().prepare("DELETE FROM bg_jobs WHERE id=?").run("voice-done-job"));
  const result = await completionResponse(f, "running");
  assert.equal(result.error, "That conversation is still running. Mark it done after it stops.");
  assert.equal(f.markers.length, 0);
});

test("voice completion rechecks authorization after Slack root reads", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t);
  f.client.conversations.replies = async () => {
    await setUser("U_MINE", { approved: false });
    return { messages: [f.root] };
  };
  assert.match((await completionResponse(f, "revoked")).error, /current conversation access/);
  assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, 0);
  assert.equal(f.markers.length, 0);
});

test("voice completion refuses mismatched roots and lost private membership", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t, { type: "group" });
  f.client.conversations.replies = async () => ({ messages: [{ ...f.root, user: "U_OTHER" }] });
  assert.match((await completionResponse(f, "root-changed")).error, /starter/);
  f.client.conversations.replies = async () => {
    f.client.conversations.members = async () => ({ members: [] });
    invalidateConversationMembers(); // Slack's member_left_channel event clears the cache
    return { messages: [f.root] };
  };
  assert.match((await completionResponse(f, "membership-lost")).error, /current conversation access/);
  assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, 0);
});

test("voice completion refuses a call that moved or ended while its root read awaited", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  for (const action of ["move", "end"]) {
    const f = await doneFixture(t);
    await channel("C_SALES");
    let release, reading;
    const started = new Promise((resolve) => { reading = resolve; });
    f.client.conversations.replies = async () => { reading(); await new Promise((resolve) => { release = resolve; }); return { messages: [f.root] }; };
    const pending = completionResponse(f, "await-" + action);
    await started;
    if (action === "move") await f.manager.switchConversation(f.call.id, "U_MINE", { channelId: "C_SALES" });
    else await f.manager.end(f.call.id, "U_MINE");
    release();
    assert.match((await pending).error, /moved or ended/);
    assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, 0);
    await f.manager.end(f.call.id, "U_MINE");
  }
});

test("voice completion reports durable Done with a pending Slack marker rather than losing the choice", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t);
  f.client.reactions.add = async () => { throw new Error("Slack unavailable"); };
  const result = await completionResponse(f, "marker-error");
  assert.equal(result.done, true); assert.equal(result.markerPending, true);
  assert.ok(getSlackThread("C_WORK", f.root.ts).completion_marker_retry_ms > 0);
});

test("voice briefing routes explicit completion to the direct tool and never infers acceptance from task success", () => {
  const prompt = buildSystemInstruction({ callerName: "Member", channelName: "#work", conversationId: "C_WORK:55.000001" });
  for (const instruction of [prompt, buildChatgptInstruction({ callerName: "Member" })]) {
    assert.match(instruction, /wait for the completion result/i);
    assert.match(instruction, /repeat the returned reason/i);
    assert.doesNotMatch(instruction, /a denial is not completion: explain that only the starter/i);
  }
  assert.match(prompt, /use mark_thread_done directly, not run_task/);
  assert.match(prompt, /Never infer completion from an agent saying its task finished/);
  assert.match(prompt, /Current conversation id for mark_thread_done: C_WORK:55\.000001/);
  assert.match(prompt, /Only say it is Done if the tool returns done:true/);
  assert.deepEqual(TOOL_DECLARATIONS.find((tool) => tool.name === "mark_thread_done").parameters.required, ["id"]);
});

test("a thread created during the voice call records caller ownership and can be completed directly", async (t) => {
  const { getSlackThread, slackThreadRootOwner } = await import("../src/gateway/slack-threads.js");
  await channel();
  const f = fixture();
  const botUserId = "B_VOICE_CREATED";
  f.client.auth = { test: async () => ({ user_id: botUserId }) };
  f.client.reactions = { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) };
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client, botUserId });
  t.after(() => f.manager.end(call.id, "U_MINE"));
  f.session = FakeSession.instances[0]; f.session.live();
  f.session.emit("tool_call", { id: "start-task", name: "run_task", args: { request: "Reply with the canary" } });
  // A running thread is never Done: wait for the task to finish rather than a fixed delay, which a
  // loaded runner overruns.
  await until(() => [...f.manager.get(call.id).tasks.values()].some((task) => task.status === "done"), "the spoken task to finish");
  const rootTs = f.manager.get(call.id).bound.threadTs;
  const root = { ts: rootTs, user: botUserId, bot_id: "B_APP", text: "Voice request" };
  f.client.conversations.replies = async () => ({ messages: [root] });
  assert.equal(slackThreadRootOwner("C_WORK", root), "U_MINE");
  assert.equal(getSlackThread("C_WORK", rootTs).title, "Reply with the canary");
  const runs = f.runs.length;
  assert.equal((await completionResponse(f, "finish-created", { id: `C_WORK:${rootTs}` })).done, true);
  assert.equal(f.runs.length, runs, "completion does not dispatch another task");
  assert.equal(f.manager.size(), 1);
});

test("voice reports a concurrent Reopen during marker delivery as open", async (t) => {
  const { getSlackThread, setSlackThreadDone } = await import("../src/gateway/slack-threads.js");
  const f = await doneFixture(t);
  f.client.reactions.add = async () => { setSlackThreadDone("C_WORK", f.root.ts, "U_MINE", false); return { ok: true }; };
  const result = await completionResponse(f, "reopened-during-marker");
  assert.equal(result.done, false);
  assert.match(result.note, /open now/);
  assert.ok(getSlackThread("C_WORK", f.root.ts).done_ms < 0);
});

test("voice refuses an unindexed thread or sudo thread after caller demotion", async (t) => {
  const { getSlackThread } = await import("../src/gateway/slack-threads.js");
  const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
  const f = await doneFixture(t);
  await setUser("U_MINE", { isAdmin: true });
  await setThreadSudo(f.entry.slug, f.root.ts, true);
  f.client.conversations.replies = async () => { await setUser("U_MINE", { isAdmin: false }); return { messages: [f.root] }; };
  assert.match((await completionResponse(f, "sudo-demoted")).error, /current conversation access/);
  assert.equal(getSlackThread("C_WORK", f.root.ts).done_ms, 0);
  await setThreadSudo(f.entry.slug, f.root.ts, false);
  getDb().prepare("DELETE FROM slack_threads WHERE channel_id=? AND thread_ts=?").run("C_WORK", f.root.ts);
  assert.match((await completionResponse(f, "unknown")).error, /could not find.*thread/i);
});

test("a new successfully posted spoken request reopens Done and resumes work in the same call", async (t) => {
  const { getSlackThread, slackThreadIsDone } = await import("../src/gateway/slack-threads.js");
  const postedTs = (Date.now() / 1000 + 1).toFixed(6);
  const f = await doneFixture(t, { post: async () => ({ messageId: postedTs }) });
  assert.equal((await completionResponse(f, "close-before-new-work")).done, true);
  f.session.emit("tool_call", { id: "new-work", name: "run_task", args: { request: "Please continue with the next change" } });
  await tick(40);
  assert.equal(slackThreadIsDone(getSlackThread("C_WORK", f.root.ts)), false);
  assert.equal(getDb().prepare("SELECT 1 FROM followup_done WHERE user_id='U_MINE' AND thread_key=?").get(`C_WORK::${f.root.ts}`), undefined);
  assert.equal(f.runs.length, 1);
  assert.equal(f.manager.size(), 1);
});


test("an answered incoming call greets with its recorded reason only once the phone audio is ready", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK", openingReason: "Review this conversation" });
  const voice = FakeSession.instances[0];
  assert.equal(voice.texts.length, 0);
  assert.equal(f.manager.audio(call.id, "U_MINE", Buffer.alloc(320)), false);
  voice.live();
  assert.equal(voice.texts.length, 0, "provider readiness alone must not speak before the phone is listening");
  f.manager.audio(call.id, "U_MINE", Buffer.alloc(320));
  assert.equal(voice.texts.length, 1);
  assert.match(voice.texts[0], /Review this conversation/);
  f.manager.audio(call.id, "U_MINE", Buffer.alloc(320));
  assert.equal(voice.texts.length, 1, "later audio never repeats the opening");
  await f.manager.end(call.id, "U_MINE");
});

// ── ChatGPT sign-in (GPT-Live): WebRTC offer, delegations, activity, accounting ──────────────
class FakeChatgptSession extends EventEmitter {
  constructor() { super(); this.ready = false; this.texts = []; this.context = []; this.responses = []; this.closed = false; }
  sendText(text) { this.texts.push(text); return true; }
  sendContext(text) { this.context.push(text); return true; }
  sendToolResponse(response) { this.responses.push(response); return true; }
  sendAudio() { return false; }
  close() { this.closed = true; }
  live() { this.ready = true; this.emit("ready"); }
}
function chatgptFixture(overrides = {}) {
  const offers = [], minuteRecords = [], limitRecords = [];
  let session = null;
  const both = { enabled: true, apiKey: "AIzaTestKey_0123456789abc", model: "gemini-3.8-live", voice: "Kore", chatgpt: { enabled: true, login: "codex-lic-0a1b2c3d", model: "gpt-live-1.1-codex", allowanceMinutes: 30 }, defaultProvider: "chatgpt" };
  const f = fixture({
    getConfig: () => both,
    startChatgpt: async (options) => { offers.push(options); session = new FakeChatgptSession(); return { session, answer: "v=0\r\nanswer", planType: "pro" }; },
    meter: ({ login, ownerId, allowanceMinutes }) => ({ login, windowMs: 18_000_000, usedMs: 12 * 60_000, ownUsedMs: 3 * 60_000, weekMs: 40 * 60_000, calls: 2, allowanceMs: allowanceMinutes * 60_000, remainingMs: allowanceMinutes ? (allowanceMinutes - 12) * 60_000 : null, limit: null, ownerId }),
    recordMinutes: async (row) => { minuteRecords.push(row); }, recordLimit: async (row) => { limitRecords.push(row); },
    runner: async (args) => {
      f.runs.push(args);
      args.onEvent?.({ kind: "tool_use", name: "Bash", target: "npm test -- --token=sk-secret" });
      await tick(25);
      return { content: "Done: the export is built.", engine: "claude", usage: { input_tokens: 10, output_tokens: 5 } };
    },
    ...overrides,
  });
  return Object.assign(f, { offers, minuteRecords, limitRecords, session: () => session });
}

test("a spoken channel name moves a ChatGPT call from the selected thread or a channel top level", async (t) => {
  const first = await channel("C_WORK", { name: "#it-qa-rack4-auto-x" });
  const second = await channel("C_SALES", { name: "#it-qa-rack4-auto" });
  const rows = [{ ...ROWS[0], channelName: first.name }, { ...ROWS[1], channelName: second.name }];
  const f = chatgptFixture({ snapshot: async () => ({ rows }) });
  f.client.conversations.members = async () => ({ ok: true, members: ["U_MINE", "U_BOT"] });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, webrtc: true });
  t.after(() => f.manager.end(call.id, "U_MINE"));
  await f.manager.offer(call.id, "U_MINE", "v=0");
  const session = f.session();
  session.live();
  async function ask(id, text) {
    session.emit("delegation", { id, text });
    await until(() => session.responses.some((r) => r.id === id), text);
    return session.responses.find((r) => r.id === id).response;
  }
  await ask("list", "What am I working on?");
  const selected = await ask("pick", "Open the second one");
  assert.equal(selected.id, "C_SALES:44.000001");
  assert.equal((await ask("read", "What did the agent say?")).messages.at(-1).text, "Earlier reply");

  const moved = await ask("move", "Switch to the IT QA rack four auto X channel");
  assert.equal(moved.switched, true, JSON.stringify(moved));
  assert.ok(f.logs.some(([event, data]) => event === "voice_call_bound" && data.channelId === "C_WORK" && data.threadTs === "" && data.topLevel));
  const read = await ask("read-again", "What did the agent say?");
  assert.deepEqual(read.messages, []);
  assert.match(read.note, /no thread is open/);

  const next = await ask("move-again", "Switch to the I T Q A rack four auto channel");
  assert.equal(next.conversation, "#it-qa-rack4-auto");
  assert.equal(next.topLevel, true);
  const fromTop = await ask("return", "Switch to the I T Q A rack four auto X channel");
  assert.equal(fromTop.conversation, first.name);
  assert.equal(fromTop.topLevel, true);
  assert.equal(f.runs.length, 0);
});

test("a ChatGPT call waits for the browser's WebRTC offer, routes delegations to the call's tools and is accounted to the plan", async () => {
  await channel();
  await channel("C_SALES", { name: "#c_sales" });
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: { style: "brief", patience: "normal", provider: "chatgpt", taskSpeed: "quick" } });
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { access: "approved", isDM: true, dmUserId: "U_MINE" });
  const f = chatgptFixture();
  f.client.conversations.members = async () => ({ ok: true, members: ["U_MINE", "U_BOT"] });
  // A client without WebRTC (the iPhone app) gets Gemini even though ChatGPT is preferred.
  const phone = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client });
  assert.equal(phone.provider, "gemini"); assert.equal(phone.awaitingOffer, false);
  await f.manager.end(phone.id, "U_MINE", "test");
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, webrtc: true });
  assert.equal(call.provider, "chatgpt"); assert.equal(call.awaitingOffer, true); assert.equal(call.model, "gpt-live-1.1-codex");
  assert.equal(call.minutes.text, "12 min used in the last 5 hours (3 min by you) · about 18 min left of 30 min", "the caller sees the plan's recent voice use");
  assert.equal(phone.minutes, undefined, "a Gemini call carries no ChatGPT meter");
  await assert.rejects(f.manager.offer(call.id, "U_OTHER", "v=0"), (e) => e.status === 404, "only the caller's browser completes the call");
  const answer = await f.manager.offer(call.id, "U_MINE", "v=0\r\noffer");
  assert.deepEqual(answer, { sdp: "v=0\r\nanswer" });
  assert.equal(f.offers[0].loginId, "codex-lic-0a1b2c3d"); assert.equal(f.offers[0].sdp, "v=0\r\noffer");
  assert.match(f.offers[0].instructions, /Delegation policy/);
  assert.match(f.offers[0].instructions, /1\. #c_work — Build the voice page/);
  await assert.rejects(f.manager.offer(call.id, "U_MINE", "v=0"), (e) => e.status === 409, "one offer per call");
  const session = f.session();
  const seen = [];
  f.manager.subscribe(call.id, "U_MINE", (event) => seen.push(event));
  session.live();
  assert.ok(f.manager.heartbeat(call.id, "U_MINE"));
  assert.deepEqual(f.manager.liveChatgpt().map(({ login, ownerId }) => ({ login, ownerId })), [{ login: "codex-lic-0a1b2c3d", ownerId: "U_MINE" }], "a running call counts toward the meter");
  // Listing and picking by number.
  session.emit("delegation", { id: "d1", text: "What am I working on?" });
  await tick();
  const listed = session.responses.at(-1);
  const { renderToolResult } = await import("../src/gateway/voice/chatgpt-live.ts");
  const wire = renderToolResult(listed.name, listed.response);
  for (const row of listed.response.conversations) assert.ok(wire.includes(JSON.stringify(row.say)));
  const listRule = "Read every returned row aloud in order, starting with its number";
  assert.ok(wire.includes(listRule), "the list result asks for spoken numbers on every row");
  assert.ok(f.offers[0].instructions.includes(listRule), "the list has its own read-back rule in the briefing");
  assert.equal(listed.id, "d1");
  assert.deepEqual(listed.response.conversations.map((c) => c.number), [1, 2]);
  assert.equal(listed.response.conversations[0].id, undefined, "GPT-Live gets numbers, never routing ids");
  session.emit("delegation", { id: "d2", text: "Open the second one." });
  await tick(20);
  assert.equal(session.responses.at(-1).response.switched, true);
  assert.equal(session.responses.at(-1).response.conversation, "#c_sales");
  session.emit("delegation", { id: "d2", text: "Open the second one." });
  await tick();
  assert.equal(session.responses.filter((r) => r.id === "d2").length, 1, "a redelivered delegation is answered once");
  // Work goes to the agent with the voice note, at quick effort; activity is tracked without the command line.
  session.emit("input_transcript", { text: "Build the export and run the tests" });
  session.emit("delegation", { id: "d3", text: "Build the export and run the tests" });
  await tick(15);
  assert.equal(session.responses.at(-1).response.status, "started");
  assert.equal(f.runs.length, 1);
  assert.match(requestOf(f.runs[0].text), /^Build the export and run the tests\n\n\[Voice call note/);
  assert.match(f.runs[0].text, /caller's own words as speech recognition heard them/);
  assert.match(f.runs[0].text, /Tiberiu: Build the export and run the tests/);
  assert.deepEqual(f.runs[0].overrides, { effort: "low" });
  session.emit("delegation", { id: "d4", text: "How's it going?" });
  await tick();
  const status = session.responses.at(-1).response.tasks[0];
  assert.equal(status.status, "running"); assert.equal(status.activity, "running a command");
  assert.ok(seen.some((e) => e.type === "task" && e.activity === "running a command"), "the overlay shows the activity");
  assert.deepEqual(session.context, ["[gateway] Task 1 is still running; the agent is running a command."]);
  assert.ok(!JSON.stringify(seen).includes("sk-secret") && !session.context.join("").includes("sk-secret"));
  await tick(40);
  assert.match(session.texts.at(-1), /^\[gateway\] Task 1 finished\. Result: Done: the export is built\./);
  // "My direct messages" reaches the caller's own DM, which has no channel name.
  session.emit("delegation", { id: "d4b", text: "Switch to my direct messages" });
  await until(() => session.responses.some((r) => r.id === "d4b"), "the DM switch");
  assert.equal(session.responses.find((r) => r.id === "d4b").response.switched, true, JSON.stringify(session.responses.find((r) => r.id === "d4b").response));
  // Unknown places are refused with a reason; goodbye hangs up.
  session.emit("delegation", { id: "d5", text: "Switch to the nowhere channel" });
  await tick();
  assert.match(session.responses.at(-1).response.error, /No channel named|No conversation or channel/);
  session.emit("usage", { audioMs: 125_000, limit: { status: "ok" } });
  assert.equal(f.limitRecords.length, 0);
  session.emit("usage", { audioMs: 125_000, limit: { status: "exceeded", resetSeconds: 900 } });
  session.emit("usage", { audioMs: 125_000, limit: { status: "exceeded", resetSeconds: 890 } });
  assert.deepEqual(f.limitRecords, [{ login: "codex-lic-0a1b2c3d", ownerId: "U_MINE", status: "exceeded", resetSeconds: 900 }], "a used-up allowance is recorded once");
  session.emit("delegation", { id: "d6", text: "Goodbye" });
  await tick(30);
  assert.equal(f.manager.get(call.id), null, "the call ended");
  assert.ok(session.closed);
  assert.equal(f.minuteRecords.length, 1);
  assert.equal(f.minuteRecords[0].login, "codex-lic-0a1b2c3d"); assert.equal(f.minuteRecords[0].ownerId, "U_MINE");
  assert.equal(f.minuteRecords[0].audioMs, 125_000); assert.equal(f.minuteRecords[0].planType, "pro"); assert.ok(f.minuteRecords[0].connectedMs >= 0);
  assert.equal(f.manager.liveChatgpt().length, 0);
  const usage = f.records.find((r) => r.engine === "chatgpt-live");
  assert.equal(usage.taskKind, "voice-call"); assert.equal(usage.result.costUSD, 0); assert.equal(usage.result.audioMs, 125_000); assert.equal(usage.model, "gpt-live-1.1-codex");
  assert.match(f.record().filter((p) => /Voice call ended/.test(p.text)).at(-1).text, /Voice call ended\* — \d+ min · 1 task · ChatGPT plan voice/);
});

test("a ChatGPT call with no offer is dropped, and a failed offer ends the call with the reason", async () => {
  await channel();
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: { provider: "chatgpt" } });
  const quiet = chatgptFixture({ offerTimeoutMs: 15 });
  const pending = await quiet.manager.start({ ownerId: "U_MINE", client: quiet.client, webrtc: true });
  await tick(40);
  assert.equal(quiet.manager.get(pending.id), null);
  assert.equal(quiet.records.length, 0, "a call that never connected records no voice usage");
  assert.equal(quiet.minuteRecords.length, 0, "and no voice minutes");
  const failing = chatgptFixture({ startChatgpt: async () => { throw Object.assign(new Error("ChatGPT voice refused the call: HTTP 401"), { status: 502 }); } });
  const call = await failing.manager.start({ ownerId: "U_MINE", client: failing.client, webrtc: true });
  await assert.rejects(failing.manager.offer(call.id, "U_MINE", "v=0"), (e) => e.status === 502 && /HTTP 401/.test(e.message));
  await tick();
  assert.equal(failing.manager.get(call.id), null);
  // Only ChatGPT on, and a client without WebRTC: refused with the remedy.
  const only = chatgptFixture({ getConfig: () => ({ enabled: true, apiKey: "", chatgpt: { enabled: true, login: "codex", model: "gpt-live-1.1-codex" }, defaultProvider: "chatgpt" }) });
  assert.equal(only.manager.available(), true);
  await assert.rejects(only.manager.start({ ownerId: "U_MINE", client: only.client }), (e) => e.status === 503 && /WebRTC/.test(e.message));
});

test("the offer and alive routes are the session owner's, CSRF-protected, and take a full-size SDP offer", async (t) => {
  await channel();
  const offers = [], beats = [];
  const f = await webFixture(t, { ui: await legacyUi() });
  f.calls.offer = async (id, ownerId, sdp) => { offers.push([id, ownerId, sdp.length]); return { sdp: "v=0\r\nanswer" }; };
  f.calls.heartbeat = (id, ownerId) => { beats.push([id, ownerId]); return true; };
  const s = await f.login();
  const sdp = "v=0\r\n" + "a=candidate:x\r\n".repeat(900);
  assert.ok(Buffer.byteLength(sdp) > 8 * 1024, "larger than the default JSON limit");
  const offer = await f.request(`${s.sessionBase}/call/call-1/offer`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ sdp }) });
  assert.equal(offer.status, 200);
  assert.deepEqual(await offer.json(), { sdp: "v=0\r\nanswer" });
  assert.deepEqual(offers, [["call-1", "U_MINE", sdp.length]]);
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/offer`, { method: "POST", headers: { cookie: s.cookie, Origin: f.base, "Content-Type": "application/json" }, body: JSON.stringify({ sdp }) })).status, 403, "the offer needs the CSRF token");
  assert.equal((await f.request(`${s.sessionBase}/call/call-1/offer`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" })).status, 400);
  const alive = await f.request(`${s.sessionBase}/call/call-1/alive`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: "{}" });
  assert.deepEqual(await alive.json(), { ok: true });
  assert.deepEqual(beats, [["call-1", "U_MINE"]]);
  // The start route passes the browser's WebRTC capability through.
  await f.request(`${s.sessionBase}/call/start`, { method: "POST", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ channelId: "C_WORK", webrtc: true }) });
  assert.equal(f.started.at(-1).webrtc, true);
  const page = await (await f.request(s.sessionBase, { headers: { cookie: s.cookie } })).text();
  assert.match(page, /data-call="minutes"/); assert.match(page, /"ChatGPT plan voice: " \+ data\.minutes\.text/);
  assert.match(page, /RTCPeerConnection/); assert.match(page, /createDataChannel\("oai-events"\)/); assert.match(page, /\/call\/" \+ id \+ "\/offer"/);
});

test("a call started on one chat system works in a conversation on another through the caller's linked account", async () => {
  const { recordPlatformThreadRequest } = await import("../src/gateway/platform-threads.js");
  for (const table of ["platform_threads", "platform_thread_messages", "platform_thread_participants"]) getDb().exec(`DELETE FROM ${table}`);
  const TEAMS = "teams:19:abc@thread.tacv2", THREAD = "1700000000001";
  await channel(); await channel(TEAMS, { name: "finance" });
  const teams = await getChannelEntry(TEAMS);
  await setUser("29:me", { approved: true, isAdmin: false, name: "Tiberiu", platform: "msteams" });
  recordPlatformThreadRequest({ channelId: TEAMS, slug: teams.slug, threadKey: THREAD, messageId: "root", userId: "29:me", title: "Quarter close", opened: true, threaded: true, at: 1_000 });
  const teamsClient = { via: "msteams" }, posts = [], asked = [];
  let stands = true;
  const f = fixture({
    identities: async (userId) => userId === "U_MINE" && stands ? [{ userId: "U_MINE", platform: "slack" }, { userId: "29:me", platform: "msteams" }] : [{ userId, platform: "slack" }],
    connection: (platform) => platform === "msteams" ? { client: teamsClient } : null,
    access: async (client, userId) => {
      asked.push([client === teamsClient ? "msteams" : "slack", userId]);
      // Each account answers for its own chat system only.
      return { user: { approved: true, isAdmin: false }, allows: (entry) => String(entry.channelId).startsWith("teams:") ? userId === "29:me" : userId === "U_MINE" };
    },
    snapshot: async (_client, owner) => ({ rows: owner === "29:me" ? [{ channel_id: TEAMS, thread_ts: THREAD, title: "Quarter close", channelName: "finance", status: "idle", last_message_ms: 9_000 }] : ROWS.filter((row) => row.status !== "done"), unavailable: false }),
    readThread: async (client) => [{ ts: "1", from: client === teamsClient ? "Tiberiu" : "U_MINE", name: "Tiberiu", text: "Please close the quarter" }],
    post: async (client, args) => { posts.push({ via: client === teamsClient ? "msteams" : "slack", ...args }); return { messageId: `${posts.length}00.000100` }; },
    deliver: async (client, args) => { posts.push({ via: client === teamsClient ? "msteams" : "slack", delivered: true, ...args }); },
  });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  session.live();
  session.emit("tool_call", { id: "x1", name: "list_conversations", args: {} });
  await tick();
  assert.deepEqual(session.responses.at(-1).response.conversations.map((row) => [row.id, row.channel]).slice(0, 2), [[`${TEAMS}:${THREAD}`, "#finance · Microsoft Teams"], ["C_WORK:55.000001", "#c_work · Slack"]]);
  session.emit("tool_call", { id: "x2", name: "switch_conversation", args: { id: `${TEAMS}:${THREAD}` } });
  await tick(20);
  const switched = session.responses.at(-1).response;
  assert.equal(switched.switched, true); assert.equal(switched.title, "Quarter close");
  assert.deepEqual(switched.recentMessages, [{ from: "Tiberiu", text: "Please close the quarter" }]);
  assert.equal(posts.filter((post) => post.conversationId === TEAMS).length, 0, "joining a thread posts nothing into it");
  assert.ok(asked.some(([via, userId]) => via === "msteams" && userId === "29:me"), "the linked account is the one admitted");
  assert.ok(!asked.some(([via, userId]) => via === "msteams" && userId === "U_MINE"), "the calling account is never asked about another chat system's conversation");

  session.emit("tool_call", { id: "x3", name: "run_task", args: { request: "Close the quarter" } });
  await tick(40);
  assert.deepEqual([f.runs[0].channelId, f.runs[0].threadKey, f.runs[0].authorId, f.runs[0].origin], [TEAMS, THREAD, "29:me", VOICE_CALL_ORIGIN], "the turn is authored by the linked account");
  assert.equal(f.records.at(-1).authorId, "29:me");
  const request = posts.find((post) => /voice call\)/.test(String(post.text)));
  assert.deepEqual([request.via, request.conversationId, request.threadKey], ["msteams", TEAMS, THREAD]);
  assert.ok(posts.some((post) => post.delivered && post.via === "msteams" && post.channel === TEAMS));

  // The link is asked again for as long as the call lasts: once an administrator removes it, the
  // call can no longer read the thread or run anything in it as the account it was admitted with.
  session.emit("tool_call", { id: "x4", name: "read_thread", args: {} });
  await tick(20);
  assert.deepEqual(session.responses.at(-1).response.messages, [{ from: "Tiberiu", text: "Please close the quarter" }]);
  stands = false;
  session.emit("tool_call", { id: "x5", name: "read_thread", args: {} });
  await tick(20);
  assert.match(session.responses.at(-1).response.error, /not authorized/);
  assert.equal(session.responses.at(-1).response.messages, undefined);
  session.emit("tool_call", { id: "x6", name: "run_task", args: { request: "Reopen the quarter" } });
  await tick(40);
  assert.equal(f.runs.length, 1, "nothing more runs through a removed link");
  assert.ok(posts.some((post) => /could not run: The caller no longer has access to this thread/.test(String(post.text))));
  await f.manager.end(call.id, "U_MINE");
  // The record is in the caller's own Slack direct message; everything in the Teams conversation
  // — the hub, the request, the answer — went through Teams.
  const summary = posts.find((post) => /Voice call ended/.test(String(post.text)) && post.conversationId === "D_MINE");
  assert.deepEqual([summary.via, summary.threadKey], ["slack", "900.000001"]);
  assert.ok(posts.filter((post) => post.conversationId === TEAMS || post.channel === TEAMS).every((post) => post.via === "msteams"), "nothing about a Teams thread is posted through another chat system");
  assert.ok(posts.filter((post) => post.conversationId === "D_MINE").every((post) => post.via === "slack"));

  // Without the link the same id is not the caller's.
  const alone = fixture({ identities: async (userId) => [{ userId, platform: "slack" }], connection: () => null,
    access: async () => ({ user: { approved: true, isAdmin: false }, allows: () => true }) });
  await alone.manager.start({ ownerId: "U_MINE", client: alone.client, teamId: "T_WORK" });
  const second = FakeSession.instances[0];
  second.live();
  second.emit("tool_call", { id: "y1", name: "switch_conversation", args: { id: `${TEAMS}:${THREAD}` } });
  await tick(20);
  assert.match(second.responses.at(-1).response.error, /not authorized/);
  assert.equal(alone.posted.length, 0);
});

test("asked to search everything, the voice searches every agent thread of the channel and can switch into one that is not the caller's", async () => {
  await channel();
  const OTHERS = { channel_id: "C_WORK", thread_ts: "66.000001", title: "Ana's deploy", channelName: "#c_work", status: "idle", last_message_ms: 9_000 };
  const asked = [];
  const f = fixture({ channelThreads: async (_client, userId, channelId, requested) => {
    asked.push({ userId, channelId, ...requested });
    const rows = channelId === "C_WORK" ? [OTHERS] : [];
    return { rows: requested.threadKey ? rows.filter((row) => row.thread_ts === requested.threadKey) : rows.filter((row) => !requested.search || /deploy/i.test(requested.search)) };
  } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "s1", name: "search_conversations", args: { query: "deploy" } });
  await tick();
  assert.deepEqual(session.responses.at(-1).response.conversations.map((c) => c.id), ["C_WORK:33.000001"], "the caller's own threads by default");
  session.emit("tool_call", { id: "s2", name: "search_conversations", args: { query: "deploy", everything: true } });
  await tick();
  const everything = session.responses.at(-1).response;
  assert.deepEqual(everything.conversations.map((c) => [c.id, c.title]), [["C_WORK:66.000001", "Ana's deploy"]]);
  assert.equal(everything.everything, true);
  assert.deepEqual(asked[0], { userId: "U_MINE", channelId: "C_WORK", filter: "all-statuses", search: "deploy", pageSize: 1000 }, "the channel the call is in");
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "search_conversations").description, /EVERY thread the agent took part in within one channel/);
  session.emit("tool_call", { id: "s3", name: "switch_conversation", args: { id: "C_WORK:66.000001" } });
  await tick(20);
  assert.equal(session.responses.at(-1).response.switched, true, "a thread of a channel the caller can see is open to the call");
  session.emit("tool_call", { id: "s4", name: "run_task", args: { request: "What is blocking the deploy?" } });
  await tick(40);
  assert.deepEqual([f.runs[0].threadKey, f.runs[0].authorId], ["66.000001", "U_MINE"]);
  await f.manager.end(call.id, "U_MINE");
});

// CONV-SERVICE-ACTIVITY-01 (2026-12-14), the channel-wide half: searching everything in a channel
// read its newest 500 threads and called that page the total, saying nothing of the rest.
test("asked to search everything in a channel with more threads than a read lists, the voice says the real total and that the list was cut", async () => {
  await channel();
  const rows = Array.from({ length: 1000 }, (_, i) => ({ channel_id: "C_WORK", thread_ts: `${2000 + i}.000001`, title: `Deploy ${i}`, channelName: "#c_work", status: "idle", last_message_ms: 50_000 - i }));
  const counts = (n) => ({ active: n, open: n, working: 0, waiting: 0, error: 0, idle: n, later: 0, done: 0, hidden: 0 });
  const f = fixture({ channelThreads: async () => ({ rows, total: 1028, truncated: true, beyondTotal: 28,
    // A count for another conversation never joins this channel's.
    beyond: [{ channel_id: "C_WORK", channelName: "#c_work", isDM: false, counts: counts(28), total: 28 }, { channel_id: "C_ELSEWHERE", channelName: "#c_elsewhere", isDM: false, counts: counts(5), total: 5 }] }) });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", client: f.client });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "w1", name: "search_conversations", args: { query: "deploy", everything: true } });
  await tick();
  const answer = session.responses.at(-1).response;
  assert.equal(answer.total, 1028);
  assert.deepEqual(answer.cut, { read: 1000, total: 1028, say: "showing the newest 1,000 of 1,028; search with a word from the title to find older ones" });
  assert.match(answer.summary, /^These are the 8 most recent of 1028 matching conversations;[^]*The list holds only the newest 1000 of the 1028; search_conversations with words of a title finds an older one\./);
  await f.manager.end(call.id, "U_MINE");
});

// fire158 CONV-SERVICE-ACTIVITY-01: the call-start briefing listed the eight newest of 253 open
// conversations with no count, and the voice told the caller "you have eight". The briefing is its
// only knowledge until it calls a tool, so the list's own total must travel with the page.
test("the call-start briefing says how many open conversations the caller has in all, not only the page of the newest", async () => {
  await channel();
  const many = Array.from({ length: 253 }, (_, i) => ({ channel_id: i % 2 ? "C_WORK" : "C_SALES", thread_ts: `${1000 + i}.000001`,
    title: `Thread ${i}`, channelName: i % 2 ? "#c_work" : "#c_sales", status: "idle", last_message_ms: 10_000 + i }));
  const f = fixture({ snapshot: async () => ({ rows: many, total: many.length, unavailable: false }) });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const prompt = FakeSession.instances.at(-1).options.systemInstruction;
  assert.match(prompt, /The caller has 253 open conversations in all; these are only the 8 most recent \(ids for switch_conversation; a title only helps find a conversation, it is not what that conversation says now and never answers a question about the conversation the call is in\):\n1\. \[C_SALES:1252\.000001\] #c_sales — Thread 252 \(idle/);
  assert.match(prompt, /\n6\. \[C_WORK:1247\.000001\] #c_work — Thread 247 \(idle/, "every row names its own channel");
  assert.match(prompt, /8\. \[C_WORK:1245\.000001\] #c_work — Thread 245 \(idle/);
  assert.match(prompt, /When asked how many conversations they have, say 253, never 8\./);
  await f.manager.end(call.id, "U_MINE");

  const chatgpt = buildChatgptInstruction({ callerName: "A", conversations: [{ id: "C:1", channel: "#c", title: "T", status: "idle" }], conversationsTotal: 40 });
  assert.match(chatgpt, /The caller has 40 open conversations in all; these are only the 1 most recent, numbered:\n1\. #c — T \(idle\)\nWhen asked how many conversations they have, say 40, never 1\./);
  // A complete list says so; an unknown total keeps the page-only wording and claims no count.
  assert.match(buildSystemInstruction({ callerName: "A", conversations: [{ id: "C:1", channel: "#c", title: "T", status: "idle" }], conversationsTotal: 1 }), /The caller has 1 open conversation in all, listed here/);
  const unknown = buildSystemInstruction({ callerName: "A", conversations: [{ id: "C:1", channel: "#c", title: "T", status: "idle" }] });
  assert.match(unknown, /The caller's most recent open conversations \(ids for switch_conversation; [^)]+\)/);
  assert.doesNotMatch(unknown, /in all/);
  // The tool result carries the same two facts, and its description says the list is not the count.
  assert.match(TOOL_DECLARATIONS.find((tool) => tool.name === "list_conversations").description, /total is how many match in all/);
});

// ── QA regressions (2026-12-03): CALL-SWITCH-01, VOICE-DM-01, CONV-SERVICE-VOICE-01, CONV-SERVICE-ACTIVITY-01 ──

test("CALL-SWITCH-01: a spoken remark and a cut-off request are held at the gateway and post nothing; a confirmed or complete request is posted once and echoed back", async () => {
  const { EXACT_REQUEST_RULE, CHATGPT_EXACT_REQUEST_RULE } = await import("../src/gateway/voice/calls.js");
  await channel(); await channel("C_SALES");
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  assert.ok(session.options.systemInstruction.includes(EXACT_REQUEST_RULE), "the Gemini briefing asks for the complete words and a read-back");
  assert.match(EXACT_REQUEST_RULE, /complete words, never shortened or reworded[^.]*every exact word, name, number and marker/);
  assert.match(EXACT_REQUEST_RULE, /looks cut off[^.]*say back what you heard and ask them to finish or confirm it before sending/);
  assert.match(EXACT_REQUEST_RULE, /repeating any exact word, name, number or marker/);
  assert.match(CHATGPT_EXACT_REQUEST_RULE, /if they confirm with a yes, the gateway sends the held request/);
  const run = TOOL_DECLARATIONS.find((t) => t.name === "run_task");
  assert.equal(run.parameters.properties.confirmed.type, "boolean");
  assert.match(run.description, /sent:false, posting nothing, for a remark or a request that ends mid-phrase/);
  session.live();
  // Thread A: "This is the first thread." is a remark — no request, no turn, nothing in thread A.
  session.emit("input_transcript", { text: "This is the first thread." });
  session.emit("tool_call", { id: "r1", name: "run_task", args: { request: "This is the first thread." } });
  await until(() => session.responses.some((r) => r.id === "r1"), "the remark answer");
  const remark = session.responses.find((r) => r.id === "r1");
  assert.equal(remark.response.sent, false); assert.equal(remark.response.held, "remark");
  assert.match(remark.response.note, /asks for nothing[^.]*conversation, not a request/);
  assert.equal(remark.scheduling, "WHEN_IDLE");
  await tick(20);
  assert.equal(f.runs.length, 0, "no engine turn for a remark");
  assert.equal(f.inThread("C_WORK", "55.000001").length, 0, "thread A gets no request, notice or marker");
  assert.ok(f.logs.some(([name, data]) => name === "voice_request_held" && data.reason === "remark"));
  // Thread B: the recognizer stopped mid-phrase; the gateway holds it and the voice asks.
  session.emit("tool_call", { id: "s1", name: "switch_conversation", args: { id: "C_SALES:44.000001" } });
  await until(() => session.responses.some((r) => r.id === "s1"), "the switch to B");
  session.emit("tool_call", { id: "r2", name: "run_task", args: { request: "Reply with the words switch marker bravo seven in the" } });
  await until(() => session.responses.some((r) => r.id === "r2"), "the cut-off answer");
  const cut = session.responses.find((r) => r.id === "r2").response;
  assert.deepEqual({ sent: cut.sent, held: cut.held }, { sent: false, held: "cut-off" });
  assert.match(cut.note, /looks cut off \(it ends on "the"\)/);
  assert.equal(f.inThread("C_SALES", "44.000001").length, 0, "a cut-off request is not posted");
  // The caller finishes it: the complete request is posted once, and the answer echoes it word for word.
  const marker = "Reply with the words switch marker bravo seven in the current thread";
  session.emit("tool_call", { id: "r3", name: "run_task", args: { request: marker } });
  await until(() => f.runs.length === 1 && session.responses.some((r) => r.id === "r3"), "the complete request");
  assert.deepEqual(session.responses.find((r) => r.id === "r3").response, { status: "started", task: 1, conversation: "#c_sales", sent: marker });
  assert.equal(f.inThread("C_SALES", "44.000001").filter((p) => /voice call\)/.test(p.text)).length, 1);
  assert.match(requestOf(f.runs[0].text), new RegExp(`^${marker}`));
  // A remark the caller asks to send anyway goes through once confirmed.
  session.emit("tool_call", { id: "r4", name: "run_task", args: { request: "OK", confirmed: true } });
  await until(() => f.runs.length === 2, "the confirmed remark");
  assert.equal(f.inThread("C_WORK", "55.000001").length, 0, "thread A still holds nothing");
  await f.manager.end(call.id, "U_MINE", "test");
});

test("CALL-SWITCH-01 (ChatGPT voice): a held request is sent when the caller confirms it with a yes, and only then", async () => {
  await channel();
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: { provider: "chatgpt" } });
  const f = chatgptFixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, webrtc: true });
  await f.manager.offer(call.id, "U_MINE", "v=0\r\noffer");
  const { CHATGPT_EXACT_REQUEST_RULE, CHATGPT_NO_REFUSAL_RULE } = await import("../src/gateway/voice/calls.js");
  assert.ok(f.offers[0].instructions.includes(CHATGPT_EXACT_REQUEST_RULE) && f.offers[0].instructions.includes(CHATGPT_NO_REFUSAL_RULE));
  const session = f.session(); session.live();
  session.emit("delegation", { id: "g1", text: "This is the first thread." });
  await until(() => session.responses.some((r) => r.id === "g1"), "the held remark");
  assert.equal(session.responses.find((r) => r.id === "g1").response.held, "remark");
  assert.match(session.responses.find((r) => r.id === "g1").response.note, /delegate their answer and the gateway sends it/);
  session.emit("delegation", { id: "g2", text: "Reply with the word" });
  await until(() => session.responses.some((r) => r.id === "g2"), "the held cut-off request");
  assert.equal(session.responses.find((r) => r.id === "g2").response.held, "cut-off");
  assert.equal(f.runs.length, 0);
  session.emit("delegation", { id: "g3", text: "Yes, send it." });
  await until(() => f.runs.length === 1 && session.responses.some((r) => r.id === "g3"), "the confirmed request");
  assert.equal(session.responses.find((r) => r.id === "g3").response.sent, "Reply with the word");
  assert.equal(f.inThread("C_WORK", "55.000001").filter((p) => /voice call\)/.test(p.text)).length, 1, "exactly one request posted");
  await f.manager.end(call.id, "U_MINE", "test");
});

test("VOICE-DM-01: in the caller's DM, \"what's in my direct messages?\" sent as a task is answered with the DM's threads and never posted, and a DM read says it is one thread", async () => {
  const { DM_BOUND_NOTE } = await import("../src/gateway/voice/calls.js");
  await channel();
  await upsertChannelEntry("D_MINE", { name: "D_MINE", type: "im", isDM: true });
  await saveChannelMeta((await getChannelEntry("D_MINE")).slug, { access: "approved", isDM: true, dmUserId: "U_MINE" });
  const dmRows = [
    { channel_id: "D_MINE", thread_ts: "77.000001", title: "Check my unread mail", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 5_000 },
    { channel_id: "D_MINE", thread_ts: "78.000001", title: "Plan the offsite", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 4_000 },
  ];
  const f = fixture({ snapshot: async () => ({ rows: [...dmRows, ...ROWS] }) });
  f.client.conversations.members = async () => ({ ok: true, members: ["U_MINE", "U_BOT"] });
  // A call started from a DM thread is told, where it learns its place, that the DM holds several threads.
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "D_MINE", threadTs: "77.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  assert.match(session.options.systemInstruction, /currently in the Slack conversation your direct messages, in the thread "Check my unread mail" — one thread of the caller's direct messages, which hold several\./);
  assert.ok(session.options.systemInstruction.includes(DM_BOUND_NOTE));
  session.live();
  for (const [id, question] of [["q1", "What is in my direct messages?"], ["q2", "What's in my DMs?"]]) {
    session.emit("tool_call", { id, name: "run_task", args: { request: question } });
    await until(() => session.responses.some((r) => r.id === id), question);
    const answer = session.responses.find((r) => r.id === id).response;
    assert.equal(answer.sent, false, question);
    assert.deepEqual(answer.conversations.map((c) => c.title), ["Check my unread mail", "Plan the offsite"], question);
    assert.ok(answer.conversations.every((c) => c.channel === "Personal conversation with Tiberiu"));
  }
  await tick(20);
  assert.equal(f.runs.length, 0, "the question never becomes a task");
  assert.equal(f.inThread("D_MINE", "77.000001").length, 0, "nothing is posted in the DM thread");
  session.emit("tool_call", { id: "rd", name: "read_thread", args: {} });
  await until(() => session.responses.some((r) => r.id === "rd"), "the DM read");
  const read = session.responses.find((r) => r.id === "rd").response;
  assert.equal(read.title, "Check my unread mail");
  assert.match(read.scope, /ONE thread of the caller's direct messages, not all of them[^.]*list_conversations with channel "direct messages"/);
  await f.manager.end(call.id, "U_MINE", "test");
});

test("CONV-SERVICE-VOICE-01: the voice reads a conversation the caller names by title without moving the call, knows the current thread's title and never refuses in the abstract", async () => {
  const { NO_REFUSAL_RULE } = await import("../src/gateway/voice/calls.js");
  await channel(); await channel("C_SALES");
  const reads = [];
  const f = fixture({ readThread: async (_client, channelId, threadTs, { limit } = {}) => { reads.push(`${channelId}:${threadTs}`); return [{ ts: "1", from: "U_MINE", text: `Question in ${channelId}` }, { ts: "2", from: "agent", text: `Answer in ${channelId}` }].slice(0, limit); } });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  const prompt = session.options.systemInstruction;
  assert.match(prompt, /currently in the Slack conversation #c_work, in the thread "Build the voice page"\./, "the briefing names the current thread");
  assert.ok(prompt.includes(NO_REFUSAL_RULE));
  assert.match(NO_REFUSAL_RULE, /^Never answer that you cannot help, that you are only a language model[^.]*what your tools do\. To read a conversation the caller names, call read_thread with its title/);
  const read = TOOL_DECLARATIONS.find((t) => t.name === "read_thread");
  assert.deepEqual(Object.keys(read.parameters.properties).sort(), ["id", "limit", "title"]);
  assert.match(read.description, /another of the caller's conversations named by its title or its id[^.]*without moving the call/);
  session.live();
  // "Read me the last messages of the Pipeline review thread": another conversation, read in place.
  reads.length = 0;
  session.emit("tool_call", { id: "t1", name: "read_thread", args: { title: "Pipeline review thread" } });
  await until(() => session.responses.some((r) => r.id === "t1"), "the titled read");
  const other = session.responses.find((r) => r.id === "t1").response;
  assert.deepEqual({ conversation: other.conversation, title: other.title, id: other.id, current: other.current }, { conversation: "#c_sales", title: "Pipeline review for Q4", id: "C_SALES:44.000001", current: false });
  assert.deepEqual(other.messages, [{ from: "Tiberiu", text: "Question in C_SALES" }, { from: "Agent", text: "Answer in C_SALES" }]);
  assert.deepEqual(reads, ["C_SALES:44.000001"]);
  assert.equal(f.manager.get(call.id).bound.channelId, "C_WORK", "reading never moves the call");
  // The current thread's own title (and "this thread") reads the current thread.
  for (const [id, args] of [["t2", { title: "build the voice" }], ["t3", { title: "this thread" }], ["t4", {}], ["t5", { id: "C_WORK:55.000001" }]]) {
    session.emit("tool_call", { id, name: "read_thread", args });
    await until(() => session.responses.some((r) => r.id === id), id);
    const here = session.responses.find((r) => r.id === id).response;
    assert.equal(here.current, true, id); assert.equal(here.title, "Build the voice page", id);
  }
  // By id from a list, and an unknown title says what to do instead of a refusal.
  session.emit("tool_call", { id: "t6", name: "read_thread", args: { id: "C_SALES:44.000001", limit: 1 } });
  await until(() => session.responses.some((r) => r.id === "t6"), "the read by id");
  assert.deepEqual(session.responses.find((r) => r.id === "t6").response.messages, [{ from: "Tiberiu", text: "Question in C_SALES" }]);
  session.emit("tool_call", { id: "t7", name: "read_thread", args: { title: "Otter" } });
  await until(() => session.responses.some((r) => r.id === "t7"), "the unknown title");
  assert.match(session.responses.find((r) => r.id === "t7").response.error, /None of the caller's conversations is titled like "Otter"\. Use list_conversations or search_conversations/);
  // A thread the caller may not open is refused by the same rule as a switch.
  await channel("C_PRIVATE", { access: "admins" });
  session.emit("tool_call", { id: "t8", name: "read_thread", args: { id: "C_PRIVATE:9.000001" } });
  await until(() => session.responses.some((r) => r.id === "t8"), "the refused read");
  assert.match(session.responses.find((r) => r.id === "t8").response.error, /not authorized/);
  // The same question mis-sent as a task is answered here, never posted.
  session.emit("tool_call", { id: "t9", name: "run_task", args: { request: "Read me the last messages of the Pipeline review thread." } });
  await until(() => session.responses.some((r) => r.id === "t9"), "the read sent as a task");
  const asTask = session.responses.find((r) => r.id === "t9").response;
  assert.equal(asTask.sent, false); assert.equal(asTask.title, "Pipeline review for Q4");
  await tick(20);
  assert.equal(f.runs.length, 0); assert.equal(f.posted.filter((p) => /voice call\)/.test(p.text)).length, 0);
  await f.manager.end(call.id, "U_MINE", "test");
});

test("CONV-SERVICE-VOICE-01 (ChatGPT voice): \"read me the last messages of <title>\" is routed to a titled read", async () => {
  await channel(); await channel("C_SALES");
  await setUser("U_MINE", { approved: true, isAdmin: false, name: "Tiberiu", voicePreferences: { provider: "chatgpt" } });
  const f = chatgptFixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, webrtc: true });
  await f.manager.offer(call.id, "U_MINE", "v=0\r\noffer");
  assert.match(f.offers[0].instructions, /currently in the Slack conversation #c_work, in the thread "Build the voice page"\./);
  const session = f.session(); session.live();
  session.emit("delegation", { id: "g1", text: "Read me the last messages of the Pipeline review thread." });
  await until(() => session.responses.some((r) => r.id === "g1"), "the routed read");
  const read = session.responses.find((r) => r.id === "g1").response;
  assert.deepEqual({ conversation: read.conversation, title: read.title, current: read.current }, { conversation: "#c_sales", title: "Pipeline review for Q4", current: false });
  assert.equal(f.runs.length, 0);
  await f.manager.end(call.id, "U_MINE", "test");
});

test("CONV-SERVICE-ACTIVITY-01: a list result names each row with its own channel and says the true total and that only a page was read", async () => {
  const { LIST_ROWS_RULE } = await import("../src/gateway/voice/calls.js");
  await channel();
  // 253 open rows; the newest share one title across two channels, as call hubs do.
  const many = Array.from({ length: 253 }, (_, i) => ({ channel_id: i % 2 ? "C_WORK" : "C_SALES", thread_ts: `${1000 + i}.000001`,
    title: i >= 245 ? "Voice call with Apps" : `Thread ${i}`, channelName: i % 2 ? "#c_work" : "#c_sales", status: "idle", last_message_ms: 10_000 + i }));
  const f = fixture({ snapshot: async (_client, _owner, requested) => {
    const needle = String(requested.search || "").toLowerCase();
    const rows = many.filter((row) => !needle || `${row.title} ${row.channelName}`.toLowerCase().includes(needle));
    return { rows, total: rows.length, unavailable: false };
  } });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0];
  assert.ok(session.options.systemInstruction.includes(LIST_ROWS_RULE));
  assert.match(LIST_ROWS_RULE, /each row's channel is the one on that row[^.]*never group rows that share a title under one channel/);
  session.live();
  session.emit("tool_call", { id: "l1", name: "list_conversations", args: {} });
  await until(() => session.responses.some((r) => r.id === "l1"), "the list");
  const listed = session.responses.find((r) => r.id === "l1").response;
  assert.equal(listed.total, 253); assert.equal(listed.more, true); assert.equal(listed.conversations.length, 8);
  // Every place is named with its count (ACTIVITY-DM-LABEL-01-A), the page's rows said beside it.
  assert.equal(listed.summary, "These are the 8 most recent of 253 open conversations; 245 more are not listed. When asked how many there are, say 253, and say you read only the most recent 8. By place: #c_sales: 127 open threads (4 in the rows); #c_work: 126 open threads (4 in the rows).");
  for (const [i, row] of listed.conversations.entries()) {
    assert.equal(row.number, i + 1);
    assert.ok(row.say.startsWith(`${i + 1}. "${row.title}" in ${row.channel}, idle`), row.say);
  }
  // Row 6 of the page is in #c_work although its neighbours with the same title are in #c_sales.
  assert.equal(listed.conversations[5].id, "C_WORK:1247.000001");
  assert.match(listed.conversations[5].say, /^6\. "Voice call with Apps" in #c_work, idle/);
  assert.match(listed.conversations[4].say, /^5\. "Voice call with Apps" in #c_sales, idle/);
  // A whole list says it is whole; a search says "matching".
  session.emit("tool_call", { id: "l2", name: "search_conversations", args: { query: "Thread 12" } });
  await until(() => session.responses.some((r) => r.id === "l2"), "the search");
  const found = session.responses.find((r) => r.id === "l2").response;
  assert.match(found.summary, /^These are the 8 most recent of 11 matching conversations; 3 more are not listed\./);
  session.emit("tool_call", { id: "l3", name: "search_conversations", args: { query: "Thread 252" } });
  await until(() => session.responses.some((r) => r.id === "l3"), "the empty search");
  assert.equal(session.responses.find((r) => r.id === "l3").response.summary, "There are no matching conversations.");
  await f.manager.end(call.id, "U_MINE", "test");
});

// CONV-SERVICE-ACTIVITY-01 (2026-12-14): the voice said "1,000 open conversations" for a caller who
// had 1,028: the chat system's read listed 1,000 and the service counted only those. The read now
// counts the threads past its bound (`beyond`), and the list's total, places and words carry them.
test("CONV-SERVICE-ACTIVITY-01: a list cut at the index bound says the real total, that only the newest were read, and how to find older ones", async () => {
  await channel();
  const listed = Array.from({ length: 1000 }, (_, i) => ({ channel_id: "C_WORK", thread_ts: `${5000 + i}.000001`, title: `Thread ${i}`, channelName: "#c_work", status: "idle", last_message_ms: 50_000 + i }));
  const beyond = [{ channel_id: "C_WORK", channelName: "#c_work", isDM: false, total: 28,
    counts: { active: 28, open: 28, working: 0, waiting: 0, error: 0, idle: 28, later: 0, done: 0, hidden: 0 } }];
  const f = fixture({ snapshot: async () => ({ rows: listed, total: 1028, truncated: true, beyondTotal: 28, beyond, unavailable: false }) });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances.at(-1);
  // The call-start briefing says the real total.
  assert.match(session.options.systemInstruction, /The caller has 1028 open conversations in all/);
  session.live();
  session.emit("tool_call", { id: "c1", name: "list_conversations", args: {} });
  await until(() => session.responses.some((r) => r.id === "c1"), "the list");
  const answer = session.responses.find((r) => r.id === "c1").response;
  assert.equal(answer.total, 1028); assert.equal(answer.counts.open, 1028);
  assert.deepEqual([answer.cut.read, answer.cut.total], [1000, 1028]);
  assert.match(answer.summary, /^These are the 8 most recent of 1028 open conversations; 1020 more are not listed\. When asked how many there are, say 1028[^]*The list holds only the newest 1000 of the 1028; search_conversations with words of a title finds an older one\./);
  assert.match(answer.summary, /#c_work: 1028 open threads \(8 in the rows\)/, "the place's count includes the threads past the bound");
  await f.manager.end(call.id, "U_MINE", "test");
});

// ACTIVITY-DM-LABEL-01-A (live QA 2026-12-14, the voice leg, failed twice): asked "which
// conversations do I have … including my personal messages", the voice listed eight channel
// threads and left the direct message out (its threads were older than the page's cut), and it
// called the place "your direct messages", never its label. The list now names every place with
// its count, the direct message first, and one rule (both providers) says to say the label.
test("ACTIVITY-DM-LABEL-01-A: a caller with 12 recent channel threads and an older direct-message thread gets a list that names \"Personal conversation with <name>\"", async () => {
  await channel();
  const channelRows = Array.from({ length: 12 }, (_, i) => ({ channel_id: "C_WORK", thread_ts: `${2000 + i}.000001`, title: `Work ${i}`,
    channelName: "#c_work", status: "idle", last_message_ms: 50_000 + i }));
  const dmRow = { channel_id: "D_MINE", thread_ts: "10.000001", title: "Check my inbox", channelName: "Personal conversation with Tiberiu", isDM: true, status: "idle", last_message_ms: 1_000 };
  const f = fixture({ snapshot: async () => ({ rows: [dmRow, ...channelRows] }) });
  const call = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances.at(-1);
  // The briefing: the page of eight leaves the DM out, the places line names it with its count.
  const prompt = session.options.systemInstruction;
  assert.doesNotMatch(prompt, /\[D_MINE:10\.000001\]/, "the DM thread is older than the page");
  assert.match(prompt, /By place: Personal conversation with Tiberiu: 1 open thread \(none in the rows\); #c_work: 12 open threads \(8 in the rows\)\./);
  session.live();
  session.emit("tool_call", { id: "p1", name: "list_conversations", args: {} });
  await until(() => session.responses.some((r) => r.id === "p1"), "the list");
  const listed = session.responses.find((r) => r.id === "p1").response;
  assert.equal(listed.conversations.length, 8);
  assert.ok(listed.conversations.every((c) => c.channel === "#c_work"), "the rows are the eight newest");
  assert.deepEqual(listed.places[0], { channel: "Personal conversation with Tiberiu", direct: true, threads: 1, listed: 0 });
  assert.match(listed.summary, /By place: Personal conversation with Tiberiu: 1 open thread \(none in the rows\); #c_work: 12 open threads \(8 in the rows\)\.$/);
  assert.doesNotMatch(JSON.stringify(listed.places), /D_MINE|#Personal/, "no id, slug or # for the DM");
  await f.manager.end(call.id, "U_MINE", "test");
});

test("ACTIVITY-DM-LABEL-01-A: one rule tells both voices to say the DM's label, never \"your direct messages\"", async () => {
  const { DIRECT_MESSAGE_LABEL_RULE, DIRECT_MESSAGE_RULE, DM_BOUND_NOTE, buildSystemInstruction, buildChatgptInstruction, placesLine } = await import("../src/gateway/voice/calls.js");
  assert.match(DIRECT_MESSAGE_LABEL_RULE, /is named "Personal conversation with <name>" \("Personal conversation" when no name is known\), exactly as their Activity page and the list show it\. When you name that place, say that label, the name part unchanged, in whatever language the rest of your sentence is in; "your direct messages" is how the gateway refers to it, never the name you say, and never say an id, a slug or "#" for it\./);
  assert.match(DIRECT_MESSAGE_LABEL_RULE, /name it too whenever the list's places show it with threads, even when none of its threads is among the rows/);
  assert.ok(DIRECT_MESSAGE_RULE.startsWith(DIRECT_MESSAGE_LABEL_RULE), "Gemini's rule starts with the shared text");
  assert.match(DM_BOUND_NOTE, /When you name this place, say its label from the list \("Personal conversation with <name>"\), not "your direct messages"\./);
  const places = [{ channel: "Personal conversation with Tiberiu", direct: true, threads: 2, listed: 0 }, { channel: "#c", direct: false, threads: 9, listed: 1 }];
  const briefing = { callerName: "Tiberiu", conversations: [{ id: "C:1", channel: "#c", title: "T", status: "idle" }], conversationsTotal: 11, places };
  for (const text of [buildSystemInstruction(briefing), buildChatgptInstruction(briefing)]) {
    assert.ok(text.includes(DIRECT_MESSAGE_LABEL_RULE), "the same rule text in both providers' instructions");
    assert.ok(text.includes("By place: Personal conversation with Tiberiu: 2 open threads (none in the rows); #c: 9 open threads (1 in the rows)."));
  }
  assert.equal(placesLine([]), "");
  assert.equal(placesLine(Array.from({ length: 14 }, (_, i) => ({ channel: `#c${i}`, direct: false, threads: 1, listed: 1 }))).endsWith("; and 2 more places."), true);
});

// QA VOICE-PERSONA-01, VOICE-DM-01: the voice answered a request for the agent itself from its
// reading tools or a list title, and once said "sent" with no task behind it. Who answers is one
// rule, early in the Gemini briefing and mirrored in run_task's description; GPT-Live is unchanged.
test("VOICE-PERSONA-01 / VOICE-DM-01: the briefing says early who answers a request, run_task mirrors it, and opening the direct messages is a switch", async () => {
  const { WHO_ANSWERS_RULE, DIRECT_MESSAGE_RULE } = await import("../src/gateway/voice/calls.js");
  assert.match(WHO_ANSWERS_RULE, /^WHO ANSWERS\. Anything the caller asks to be DONE, written, sent, changed, checked, found out or looked up \(in mail, a calendar, files, a deploy, a system or any app or account\)[^.]*is a task: send it with run_task/);
  assert.match(WHO_ANSWERS_RULE, /reading tools \(read_thread, list_conversations, search_conversations\) are ONLY for telling the caller what a thread or their list of conversations already says, when they ask to hear it/);
  assert.match(WHO_ANSWERS_RULE, /"do I have unread mail" is a task, never the conversation list/);
  assert.match(WHO_ANSWERS_RULE, /ask: "Shall I send that to the agent\?"/);
  assert.match(WHO_ANSWERS_RULE, /Say that a request was sent, posted or started ONLY after run_task answered status "started"/);
  const gemini = buildSystemInstruction({ callerName: "A", channelName: "#x", conversations: [{ id: "C:1", channel: "#y", title: "Deploy note: Birch 7.1", status: "idle" }] });
  // Once, early: right after the opening paragraph, before every other rule.
  assert.equal(gemini.split(WHO_ANSWERS_RULE).length, 2, "stated exactly once");
  assert.equal(gemini.split("\n\n")[1], WHO_ANSWERS_RULE, "the second paragraph of the briefing");
  assert.match(gemini, /a title only helps find a conversation, it is not what that conversation says now and never answers a question about the conversation the call is in/);
  const runTask = TOOL_DECLARATIONS.find((t) => t.name === "run_task").description;
  assert.match(runTask, /Use it for everything the caller asks to be done, written, sent, changed, checked or looked up \(mail, calendars, files, deploys, any app or account\) and for every question for the agent\. Only when the caller asks to HEAR what a thread or their list of conversations already says[^;]*; when unsure, ask the caller "Shall I send that to the agent\?"\. Never for a statement or remark that asks for nothing\. Say it was sent only after this tool answered status "started"\./);
  // Opening the caller's direct messages binds the call there; listing is only for "what is in" them.
  assert.match(DIRECT_MESSAGE_RULE, /When the caller asks to OPEN or go to their direct messages \("open my direct messages", "go to my DMs", "deschide mesajele directe", in any language\), call switch_conversation with channel "direct messages" at once[^;]*; do not list them first and do not ask which one\./);
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "switch_conversation").description, /open or go to their direct messages \(in any language: "open my direct messages", "go to my DMs", "deschide mesajele directe"\), call this at once with channel "direct messages": do not list them first and do not ask\./);
  // GPT-Live has no tools: its briefing is unchanged and carries none of this.
  assert.ok(!buildChatgptInstruction({ callerName: "A", channelName: "#x" }).includes(WHO_ANSWERS_RULE));
});

// QA VOICE-PERSONA-01 retest (0.7.3): "check what the last deploy said and tell me" was answered by
// the voice from the thread's own deploy note in 3 of 4 calls. The briefing quoted that note as
// "messages you have read" and said to dispatch only what is NOT in such a message, against WHO
// ANSWERS. Which rule wins is said where each of them is.
test("VOICE-PERSONA-01: a request to check is a task even when the answer seems to be in a message the voice has read, said in the rule, the briefing's thread block and run_task", async () => {
  const { WHO_ANSWERS_RULE } = await import("../src/gateway/voice/calls.js");
  assert.match(WHO_ANSWERS_RULE, /That holds even when the answer seems to be in a message you have read or that is quoted below: "check what the last deploy said and tell me" is a task for the agent, while "read me what the last deploy said" is yours to read\./);
  const gemini = buildSystemInstruction({ callerName: "A", channelName: "#x", threadContext: "Apps: Deploy note: Cedar 4.2 deployed" });
  assert.match(gemini, /relay its reply when the \[gateway\] message arrives\. A request to check, find out or look something up, or to ask the agent, is dispatched even when the answer seems to be in a message you have read \(WHO ANSWERS above\)\./);
  assert.match(gemini, /They are for telling the caller what was said when they ask to hear it, never the answer to a request to check, find out or look something up, which is a task for run_task:\nApps: Deploy note: Cedar 4.2 deployed/);
  assert.match(TOOL_DECLARATIONS.find((t) => t.name === "run_task").description, /A request to check, find out or look something up, or to ask the agent, is sent even when the answer seems to be in a message you have read\./);
});

test("VOICE-PERSONA-01: when the caller asked the agent to check something and the voice reads instead, the read is answered once with 'send it with run_task'; nothing is ever sent without run_task", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0]; session.live();
  const ask = async (id, name, args = {}) => { session.emit("tool_call", { id, name, args }); await until(() => session.responses.some((r) => r.id === id), id); return session.responses.find((r) => r.id === id).response; };
  const said = "Check what the last deploy said and tell me.";
  session.emit("input_transcript", { text: said });
  const first = await ask("r1", "read_thread");
  assert.deepEqual(first, { read: false, sendToAgent: true, request: said,
    note: "Not read: the caller asked for something to be checked, found out or looked up, which is a request for the agent, so send their words with run_task now (or, if you are unsure, ask them \"Shall I send that to the agent?\"); nothing was sent yet." });
  assert.ok(f.logs.some(([name, data]) => name === "voice_read_redirected" && data.id === call.id && data.tool === "read_thread"));
  // Once per caller line: read again (the caller may want it read after all), it is read.
  const again = await ask("r2", "read_thread");
  assert.equal(again.messages.length, 2);
  await tick(20);
  assert.deepEqual([f.runs.length, f.inThread("C_WORK", "55.000001").length], [0, 0], "the gateway sent nothing on its own");

  // A new line asking the agent: the list tool is pointed back too; the voice's own run_task then posts it.
  const next = "Find out why the staging build failed";
  session.emit("output_transcript", { text: "Shall I send that to the agent?" });
  session.emit("input_transcript", { text: next });
  assert.equal((await ask("l1", "list_conversations")).sendToAgent, true);
  assert.equal((await ask("t1", "run_task", { request: next })).status, "started");
  await until(() => f.runs.length === 1, "the turn");
  // Sent: a later read for the same caller line is a read (relaying the answer, say).
  assert.ok(Array.isArray((await ask("r3", "read_thread")).messages));
  await f.manager.end(call.id, "U_MINE");
});

test("VOICE-PERSONA-01: a misheard, reading or other utterance reaches the reading tools unchanged and sends nothing", async () => {
  await channel();
  const f = fixture();
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0]; session.live();
  let n = 0;
  const ask = async (name, args = {}) => { const id = `x${++n}`; session.emit("tool_call", { id, name, args }); await until(() => session.responses.some((r) => r.id === id), id); return session.responses.find((r) => r.id === id).response; };
  // No caller line yet.
  assert.equal((await ask("read_thread")).messages.length, 2);
  for (const text of ["Chuck what the last deploy said.", "Read me the last messages.", "Check this thread.", "What did the last deploy say?", "What am I working on?"]) {
    session.emit("output_transcript", { text: "Sure." });
    session.emit("input_transcript", { text });
    const read = await ask("read_thread");
    assert.equal(read.sendToAgent, undefined, text); assert.equal(read.messages.length, 2, text);
    assert.equal((await ask("list_conversations")).sendToAgent, undefined, text);
  }
  await tick(20);
  assert.deepEqual([f.runs.length, f.posted.filter((p) => /voice call\)/.test(p.text)).length], [0, 0]);
  assert.ok(!f.logs.some(([name]) => name === "voice_read_redirected"));
  await f.manager.end(call.id, "U_MINE");
});

test("VOICE-PERSONA-01: a read of another conversation says first that its messages are from that conversation, not the one the call is in", async () => {
  await channel(); await channel("C_SALES");
  const f = fixture({ readThread: async (_client, channelId) => [{ ts: "1", from: "U_MINE", text: `Deploy note in ${channelId}` }] });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0]; session.live();
  session.emit("tool_call", { id: "r1", name: "read_thread", args: { title: "Pipeline review" } });
  await until(() => session.responses.some((r) => r.id === "r1"), "the other read");
  const other = session.responses.find((r) => r.id === "r1").response;
  assert.equal(other.about, 'These messages are from the thread "Pipeline review for Q4" in #c_sales: ANOTHER conversation, not the one the call is in (the thread "Build the voice page" in #c_work). When you report them, say first that they come from the thread "Pipeline review for Q4" in #c_sales; never present them as this conversation\'s.');
  assert.equal(Object.keys(other)[0], "about", "the first thing the voice reads");
  assert.equal(other.current, false);
  session.emit("tool_call", { id: "r2", name: "read_thread", args: {} });
  await until(() => session.responses.some((r) => r.id === "r2"), "the current read");
  assert.equal(session.responses.find((r) => r.id === "r2").response.about, 'These messages are from the thread "Build the voice page" in #c_work, the conversation the call is in.');
  // An unbound call names the conversation it read, and claims no "call is in".
  const unbound = await f.manager.start({ ownerId: "U_MINE", client: f.client, teamId: "T_WORK" });
  const loose = FakeSession.instances.at(-1); loose.live();
  loose.emit("tool_call", { id: "r3", name: "read_thread", args: { title: "Pipeline review" } });
  await until(() => loose.responses.some((r) => r.id === "r3"), "the unbound read");
  assert.equal(loose.responses.find((r) => r.id === "r3").response.about, 'These messages are from the thread "Pipeline review for Q4" in #c_sales. When you report them, say first that they come from the thread "Pipeline review for Q4" in #c_sales.');
  await f.manager.end(call.id, "U_MINE"); await f.manager.end(unbound.id, "U_MINE");
});

test("VOICE-DM-01: the voice saying it sent a request when no run_task started one is told to correct itself, once; a request it did send is not questioned", async () => {
  const { UNSENT_CORRECTION } = await import("../src/gateway/voice/dispatch-claim.ts");
  await channel();
  const f = fixture({ claimCheckMs: 5 });
  const call = await f.manager.start({ ownerId: "U_MINE", channelId: "C_WORK", threadTs: "55.000001", client: f.client, teamId: "T_WORK" });
  const session = FakeSession.instances[0]; session.live();
  const corrections = () => session.texts.filter((text) => text === UNSENT_CORRECTION).length;
  session.emit("input_transcript", { text: "Check whether I have any unread mail and just tell me the count." });
  session.emit("output_transcript", { text: "You have 38 unread conversations. Shall I send that to the agent?" });
  session.emit("turn_complete");
  await tick(30);
  assert.equal(corrections(), 0, "a question is no claim");
  session.emit("input_transcript", { text: "Yes, send it." });
  session.emit("output_transcript", { text: "I have sent your request to the channel agent in this conversation." });
  session.emit("turn_complete");
  await until(() => corrections() === 1, "the correction");
  assert.ok(f.logs.some(([name, data]) => name === "voice_dispatch_claim_corrected" && data.id === call.id));
  // The same claim again, before the caller speaks: still one correction for that caller line.
  session.emit("output_transcript", { text: " Sorry, I have sent it." });
  session.emit("turn_complete");
  await tick(30);
  assert.equal(corrections(), 1);
  assert.equal(f.runs.length, 0, "nothing was sent");

  // Sent for real: run_task started a task, and the voice saying so is left alone.
  session.emit("input_transcript", { text: "Then please ask the agent to check my unread mail." });
  session.emit("tool_call", { id: "k1", name: "run_task", args: { request: "Check whether I have any unread mail and just tell me the count." } });
  session.emit("output_transcript", { text: "I've sent your request to the agent." });
  session.emit("turn_complete");
  await until(() => session.responses.some((r) => r.id === "k1"), "the task");
  assert.equal(session.responses.find((r) => r.id === "k1").response.status, "started");
  await tick(30);
  assert.equal(corrections(), 1, "a sent request is not questioned");
  await until(() => f.runs.length === 1, "the turn");
  await f.manager.end(call.id, "U_MINE");
});
