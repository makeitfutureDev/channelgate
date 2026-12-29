import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
// A delegated turn into a thread with earlier messages and no session starts with them
// (src/gateway/delegated-thread-context.ts); what follows the excerpt is the request.
const requestOf = (text: string) => String(text).replace(/^\[Thread context[\s\S]*?\[End of earlier thread context\.\]\n\n/, "");
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { indexSlackThread } = await load("../src/gateway/slack-threads.js");
const { resetTransports } = await load("../src/platforms/live.js");
const { createCallManager, buildSystemInstruction, buildChatgptInstruction, TOOL_DECLARATIONS, chatgptSettingsConfirmRule, CHATGPT_EXACT_REQUEST_RULE } = await load("../src/gateway/voice/calls.js");
// The rule names the harnesses the gateway offers when it is read (here: Claude Code and Codex).
const CHATGPT_SETTINGS_CONFIRM_RULE = chatgptSettingsConfirmRule();
const { VOICE_SETTINGS_CONFIRMED_PHRASE, VOICE_TASK_SETTINGS_RULE, buildVoiceTaskText } = await import("../src/gateway/voice/voice-task.ts");
const { voiceSettingsRule } = await import("../src/gateway/voice/settings-tools.ts");
const { buildChatgptSession } = await import("../src/gateway/voice/chatgpt-live.ts");
const { routeDelegation } = await import("../src/gateway/voice/delegation-router.ts");
const { checkSpokenRequest } = await import("../src/gateway/voice/request-check.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, any>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6-sol" });

const CALLER = "U_MINE";
const CHANNEL = "C_WORK", THREAD = "55.000001";
const BRIEFING = { callerName: "Caller", channelName: "#c_work", title: "First thread", conversationId: `${CHANNEL}:${THREAD}` };
const CONFIRMED = `Set the effort of this thread to high. ${VOICE_SETTINGS_CONFIRMED_PHRASE}`;
const SPOKEN = [
  { who: "caller", text: "Set the effort of this thread to high" },
  { who: "agent", text: "Change the effort of this thread to high?" },
  { who: "caller", text: "Yes." },
];

class FakeGeminiSession extends EventEmitter {
  static instances: FakeGeminiSession[] = [];
  options: Loose; ready = false; texts: string[] = []; responses: Loose[] = []; closed = false;
  constructor(options: Loose) { super(); this.options = options; FakeGeminiSession.instances.push(this); }
  sendAudio() { return this.ready; }
  sendText(text: string) { this.texts.push(text); return true; }
  sendToolResponse(response: Loose) { this.responses.push(response); return true; }
  close() { this.closed = true; }
  live() { this.ready = true; this.emit("ready"); }
}
class FakeChatgptSession extends EventEmitter {
  ready = false; texts: string[] = []; context: string[] = []; responses: Loose[] = []; closed = false;
  sendText(text: string) { this.texts.push(text); return true; }
  sendContext(text: string) { this.context.push(text); return true; }
  sendToolResponse(response: Loose) { this.responses.push(response); return true; }
  sendAudio() { return false; }
  close() { this.closed = true; }
  live() { this.ready = true; this.emit("ready"); }
}
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 1000; i++) { if (predicate()) return; await tick(); }
  assert.fail(`timed out waiting for ${label}`);
}

beforeEach(async () => {
  for (const table of ["slack_threads", "slack_thread_participants", "sessions", "channels", "channel_meta", "users", "usage", "events", "thread_overrides", "followup_done", "conversation_hubs"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports();
});

/** A call manager with both voices on, the caller in their own thread, and every run collected. */
async function manager(provider: "gemini" | "chatgpt") {
  FakeGeminiSession.instances = [];
  await setUser(CALLER, { approved: true, isAdmin: false, name: "Caller", voicePreferences: { provider } });
  await upsertChannelEntry(CHANNEL, { name: "#c_work", type: "channel", isDM: false });
  const entry = await getChannelEntry(CHANNEL);
  await saveChannelMeta(entry.slug, { access: "approved" });
  const root = { ts: THREAD, user: CALLER, text: "First thread" };
  indexSlackThread({ channelId: CHANNEL, slug: entry.slug, root, agentEngaged: true });
  const runs: Loose[] = [], offers: Loose[] = [];
  let chatgpt: FakeChatgptSession | null = null;
  const client: Loose = {
    chat: { postMessage: async () => ({ ts: "1.1" }) },
    conversations: { replies: async () => ({ messages: [root] }), members: async () => ({ members: [CALLER] }) },
    auth: { test: async () => ({ user_id: "B_VOICE" }) },
  };
  const calls = createCallManager({
    getConfig: () => ({ enabled: true, apiKey: "AIzaTestKey_0123456789abc", model: "gemini-3.8-live", voice: "Kore",
      chatgpt: { enabled: true, login: "codex-lic-0a1b2c3d", model: "gpt-live-1.1-codex", allowanceMinutes: 30 }, defaultProvider: "gemini" }),
    createSession: (options: Loose) => new FakeGeminiSession(options),
    startChatgpt: async (options: Loose) => { offers.push(options); chatgpt = new FakeChatgptSession(); return { session: chatgpt, answer: "v=0\r\nanswer", planType: "pro" }; },
    meter: () => null, recordMinutes: async () => {}, recordLimit: async () => {},
    runner: async (args: Loose) => { runs.push(args); return { content: "Done.", engine: "claude", usage: {} }; },
    queue: createRunQueue(), progress: () => null, deliver: async () => {}, record: async () => {},
    post: async () => ({ messageId: "100.000100" }),
    directMessage: async () => ({ messageId: "900.000001", conversationId: "D_MINE" }),
    link: async () => "https://chat.example/thread", directory: async () => null, log: async () => {},
    readThread: async () => [{ ts: "1", from: CALLER, text: "First thread" }],
    snapshot: async () => ({ rows: [{ channel_id: CHANNEL, thread_ts: THREAD, title: "First thread", channelName: "#c_work", status: "waiting", last_message_ms: 1 }], total: 1, unavailable: false }),
    saveMemory: async () => ({ saved: false }), saveHistory: async () => {},
    endCallGraceMs: 5, idleMs: 600_000,
  });
  return { calls, client, runs, offers, entry, chatgpt: () => chatgpt as FakeChatgptSession | null };
}

test("the GPT-Live briefing asks for a read-back and the caller's yes before a settings change is delegated, and for the result afterwards", () => {
  const briefing = buildChatgptInstruction(BRIEFING);
  assert.ok(briefing.includes(CHATGPT_SETTINGS_CONFIRM_RULE), "the briefing carries the rule");
  // What it covers: the four settings, for the thread or the conversation.
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /what the current thread or the whole conversation runs on \(the harness, meaning Claude Code or Codex, the license, the model or the effort\)/);
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /delegate the caller's exact request/);
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /read it back.*wait for their answer/i);
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /delegate their complete answer/);
  // The result afterwards, and never before the gateway's answer.
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /When the gateway's answer arrives, tell the caller in one sentence what was changed, or that nothing was changed and why/);
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /never say a setting changed before that answer/);
  // A question changes nothing and needs no yes.
  assert.match(CHATGPT_SETTINGS_CONFIRM_RULE, /changes nothing: delegate it as a question, without asking for a yes/);
  // This voice has no tools, and is told about none.
  assert.doesNotMatch(briefing, /change_setting|read_settings/);
  // It comes after the rules it is an exception to, and the whole briefing reaches the voice.
  assert.ok(briefing.indexOf(CHATGPT_EXACT_REQUEST_RULE) >= 0 && briefing.indexOf(CHATGPT_EXACT_REQUEST_RULE) < briefing.indexOf(CHATGPT_SETTINGS_CONFIRM_RULE));
  const long = buildChatgptInstruction({ ...BRIEFING, threadContext: "x".repeat(12_000) });
  assert.ok(String(buildChatgptSession({ instructions: long }).instructions).includes(CHATGPT_SETTINGS_CONFIRM_RULE), "a long thread does not push the rule out of the session's instructions");
});

test("the task a GPT-Live call dispatches tells the agent to change a setting only when the caller confirmed it, and otherwise to ask", () => {
  const text = buildVoiceTaskText({ request: CONFIRMED, callerName: "Caller", transcript: SPOKEN, provider: "chatgpt" });
  // The request is first and untouched; the rule is one line of the note, before the spoken exchange it points to.
  assert.ok(requestOf(text).startsWith(`${CONFIRMED}\n\n[Voice call note`));
  const lines = text.split("\n");
  assert.equal(lines.filter((line) => line === VOICE_TASK_SETTINGS_RULE).length, 1);
  assert.ok(lines.indexOf(VOICE_TASK_SETTINGS_RULE) < lines.indexOf("Recent spoken exchange, oldest first:"));
  assert.equal(lines.at(-1), "]");
  assert.match(VOICE_TASK_SETTINGS_RULE, /this call's voice has no settings tools/);
  assert.match(VOICE_TASK_SETTINGS_RULE, /change what this thread or this conversation runs on \(harness, license, model or effort\)/);
  assert.match(VOICE_TASK_SETTINGS_RULE, /Only a change verified by the gateway/);
  assert.match(text, /Gateway verification: no confirmed settings change/);
  const verified = buildVoiceTaskText({ request: CONFIRMED, provider: "chatgpt", confirmedSetting: true });
  assert.match(verified, /Gateway verification: the caller confirmed the request above/);
  assert.match(VOICE_TASK_SETTINGS_RULE, /Reading a setting needs no confirmation/);
  // The evidence the rule names is in the note: what the caller and the voice said, oldest first.
  assert.match(text, /Caller: Set the effort of this thread to high\nVoice: Change the effort of this thread to high\?\nCaller: Yes\./);
  // A task with nothing spoken before it still carries the rule.
  assert.ok(buildVoiceTaskText({ request: "Set the effort to high.", transcript: [], provider: "chatgpt" }).includes(VOICE_TASK_SETTINGS_RULE));
});

test("the operating manual tells the agent the same rule for a spoken task", () => {
  const guide = readFileSync(new URL("../src/gateway/gateway-usage/references/administration.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.match(guide, /A request that reaches you as a spoken task from a call \("set the effort of this thread to high"\) is a person asking: use `change_setting` and say what changed\./);
  assert.match(guide, /gateway verification in the task note/);
  assert.match(guide, /qualified yes/);

});

test("the task guard distinguishes runtime changes from settings questions and ordinary work", async () => {
  const { asksForRuntimeChange } = await import("../src/gateway/voice/settings-request.ts");
  for (const change of ["Use the model opus for this thread", "Use Claude Code here", "Make Codex this conversation's default", "Use another license", "Set this thread's reasoning effort to high"]) {
    assert.equal(asksForRuntimeChange(change), true, change);
  }
  for (const work of ["Which model is this thread on?", "Run the model tests", "Use the license file to build the package", "Use src/model.ts"]) {
    assert.equal(asksForRuntimeChange(work), false, work);
  }
});

test("a confirmed settings request is a task for the agent: never a call control, never held back as a remark or a cut-off request", () => {
  for (const request of [CONFIRMED, `Switch this thread to Codex. ${VOICE_SETTINGS_CONFIRMED_PHRASE}`, `Use the model opus for this thread. ${VOICE_SETTINGS_CONFIRMED_PHRASE}`]) {
    assert.deepEqual(routeDelegation(request), { kind: "task", request }, request);
    assert.deepEqual(checkSpokenRequest(request), { kind: "request" }, request);
  }
});

test("Gemini's path is unchanged: its own tools and rule, no GPT-Live rule, and a task note without the settings line", () => {
  const gemini = buildSystemInstruction(BRIEFING);
  assert.ok(gemini.includes(voiceSettingsRule()), "the Gemini voice keeps the rule of its settings tools");
  assert.ok(!gemini.includes(CHATGPT_SETTINGS_CONFIRM_RULE) && !gemini.includes(VOICE_SETTINGS_CONFIRMED_PHRASE));
  const names = TOOL_DECLARATIONS.map((tool: Loose) => tool.name);
  assert.ok(names.includes("read_settings") && names.includes("change_setting"));
  // No argument lets the Gemini voice say the caller agreed: the gateway hears the yes itself.
  const change = TOOL_DECLARATIONS.find((tool: Loose) => tool.name === "change_setting");
  assert.ok(!Object.keys(change.parameters.properties).includes("confirmed"));

  const forGemini = buildVoiceTaskText({ request: CONFIRMED, callerName: "Caller", transcript: SPOKEN, provider: "gemini" });
  assert.ok(!forGemini.includes(VOICE_TASK_SETTINGS_RULE) && !forGemini.includes("Settings asked by voice"));
  assert.equal(buildVoiceTaskText({ request: CONFIRMED, callerName: "Caller", transcript: SPOKEN }), forGemini, "a task with no provider named is Gemini's");
  // The two notes differ in exactly two things: who wrote the request text, and the settings line.
  const forChatgpt = buildVoiceTaskText({ request: CONFIRMED, callerName: "Caller", transcript: SPOKEN, provider: "chatgpt" });
  const withoutRule = forChatgpt.split("\n").filter((line) => line !== VOICE_TASK_SETTINGS_RULE && !line.startsWith("Gateway verification:")).join("\n");
  assert.equal(withoutRule.replace("The request text is the caller's own words as speech recognition heard them", "The voice assistant wrote the request text from what the caller said"), forGemini);
});

test("a GPT-Live call: the briefing sent to the voice has the rule, and a settings request is dispatched to the agent with the rule in its note", async (t) => {
  const f = await manager("chatgpt");
  const call = await f.calls.start({ ownerId: CALLER, channelId: CHANNEL, threadTs: THREAD, client: f.client, webrtc: true });
  t.after(() => f.calls.end(call.id, CALLER));
  assert.equal(call.provider, "chatgpt");
  await f.calls.offer(call.id, CALLER, "v=0\r\noffer");
  assert.ok(String(f.offers[0].instructions).includes(CHATGPT_SETTINGS_CONFIRM_RULE), "the session is created with the rule");
  assert.equal(FakeGeminiSession.instances.length, 0);
  const session = f.chatgpt() as FakeChatgptSession;
  session.live();

  const delegate = async (id: string, text: string) => {
    session.emit("delegation", { id, text });
    await until(() => session.responses.some(response => response.id === id), id);
    return session.responses.find(response => response.id === id)!.response;
  };
  session.emit("input_transcript", { text: SPOKEN[0].text });
  const held = await delegate("d1", SPOKEN[0].text);
  assert.equal(held.sent, false, "the initial effort request stays in the call");
  assert.match(held.note, /high/);
  assert.equal(f.runs.length, 0);
  session.emit("output_transcript", { text: "Should I send the change “" + SPOKEN[0].text + "”?" });
  session.emit("input_transcript", { text: "Yes." });
  session.emit("turn_complete");
  const accepted = await delegate("d2", "Yes.");
  assert.equal(accepted.sent, CONFIRMED);
  await until(() => f.runs.length === 1, "the confirmed request to run");
  const text = typeof f.runs[0].text === "function" ? await f.runs[0].text() : String(f.runs[0].text);
  assert.ok(requestOf(text).startsWith(CONFIRMED));
  assert.match(text, /Gateway verification: the caller confirmed the request above/);
  for (const [i, request] of ["Switch this thread to Codex.", "Switch this thread to Claude Code."].entries()) {
    session.emit("turn_complete");
    session.emit("input_transcript", { text: request });
    assert.equal((await delegate("switch" + i, request)).sent, false);
    session.emit("output_transcript", { text: request + " Is that right?" });
    session.emit("input_transcript", { text: "No, leave it." });
    assert.equal((await delegate("decline" + i, "No, leave it.")).sent, false);
  }
  assert.equal(f.runs.length, 1, "neither declined change starts a turn");

  // The gateway itself changed nothing on this voice: the change is the agent's own tool call.
  assert.deepEqual(fx.events("thread_setting_changed"), []);
  assert.deepEqual(fx.threadRows(f.entry.slug, THREAD), {});
});

test("a named model waits for a complete microphone answer even if the delegation says only yes", async (t) => {
  const f = await manager("chatgpt");
  const call = await f.calls.start({ ownerId: CALLER, channelId: CHANNEL, threadTs: THREAD, client: f.client, webrtc: true });
  t.after(() => f.calls.end(call.id, CALLER));
  await f.calls.offer(call.id, CALLER, "v=0\\r\\noffer");
  const session = f.chatgpt()!;
  session.live();
  for (const [i, request] of ["Use Opus 5.6 here.", "Use GPT-6.3 Astra here."].entries()) {
    session.emit("input_transcript", { text: request });
    session.emit("delegation", { id: "model" + i, text: request });
    await until(() => session.responses.some(r => r.id === "model" + i), "the proposal");
    assert.equal(session.responses.at(-1)?.response.sent, false, request);
    session.emit("output_transcript", { text: "Should I send the change “" + request + "”?" });
    session.emit("input_transcript", { text: "Yes" });
    session.emit("delegation", { id: "answer" + i, text: "Yes" });
    session.emit("input_transcript", { text: ", but use medium effort too." });
    session.emit("turn_complete");
    await until(() => session.responses.some(r => r.id === "answer" + i), "the answer");
    assert.equal(session.responses.at(-1)?.response.sent, false);
    assert.match(session.responses.at(-1)?.response.note, /ask/i);
  }
  assert.equal(f.runs.length, 0);
  assert.deepEqual(fx.events("thread_setting_changed"), []);
});

test("a Gemini call: the voice is given its settings tools and their rule, and a dispatched task has no settings line", async (t) => {
  const f = await manager("gemini");
  const call = await f.calls.start({ ownerId: CALLER, channelId: CHANNEL, threadTs: THREAD, client: f.client, webrtc: true });
  t.after(() => f.calls.end(call.id, CALLER));
  assert.equal(call.provider, "gemini");
  const session = FakeGeminiSession.instances[0];
  assert.ok(String(session.options.systemInstruction).includes(voiceSettingsRule()));
  assert.ok(!String(session.options.systemInstruction).includes(CHATGPT_SETTINGS_CONFIRM_RULE));
  assert.equal(f.offers.length, 0);
  session.live();
  session.emit("tool_call", { id: "misrouted", name: "run_task", args: { request: "Set the effort to high", confirmed: true } });
  await until(() => session.responses.some(response => response.id === "misrouted"), "the settings redirect");
  assert.equal(session.responses.find(response => response.id === "misrouted")!.response.sent, false);
  assert.match(session.responses.find(response => response.id === "misrouted")!.response.note, /change_setting/);
  assert.equal(f.runs.length, 0);
  session.emit("tool_call", { id: "t1", name: "run_task", args: { request: "Build the export and run the tests" } });
  await until(() => f.runs.length === 1, "the task to run");
  const text = typeof f.runs[0].text === "function" ? await f.runs[0].text() : String(f.runs[0].text);
  assert.ok(requestOf(text).startsWith("Build the export and run the tests\n\n[Voice call note"));
  assert.ok(!text.includes(VOICE_TASK_SETTINGS_RULE) && !text.includes(VOICE_SETTINGS_CONFIRMED_PHRASE));
});
