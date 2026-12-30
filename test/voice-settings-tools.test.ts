// The voice call's door to the settings layer (src/gateway/voice/settings-tools.ts), driven
// through the real call manager with a scripted voice session: `read_settings` and
// `change_setting` for the thread a call is in. What is proven here is the rule that a spoken
// change is never made on the voice model's word alone: the first call only reads back, and the
// second one changes the thread only when the caller's own words, heard after the voice spoke
// again, are a yes. Two calls in a row, a yes from before the read-back, a "yes" the voice read
// out itself, a call that moved, another tool call in between and a plan that is too old all
// change nothing; and the layer still asks who the caller is directly before it writes.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { beforeEach } from "node:test";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const load = (name: string) => import(name);
const { getDb } = await load("../src/db/index.js");
const { saveSettings } = await load("../src/config/settings.js");
const { setUser, upsertChannelEntry, getChannelEntry, saveChannelMeta } = await load("../src/config/store.js");
const { createRunQueue } = await load("../src/slack/util.js");
const { indexSlackThread } = await load("../src/gateway/slack-threads.js");
const { recordPlatformThreadRequest } = await load("../src/gateway/platform-threads.js");
const { setActivityIdentities } = await load("../src/config/activity-identities.js");
const { registerTransport, resetTransports } = await load("../src/platforms/live.js");
const { createCallManager, buildSystemInstruction, buildChatgptInstruction, TOOL_DECLARATIONS } = await load("../src/gateway/voice/calls.js");
const { createSettingsRegistry, defineSetting } = await import("../src/gateway/settings/registry.ts");
const { createSettingsService } = await import("../src/gateway/settings/service.ts");
const { RUNTIME_SETTINGS, RUNTIME_EFFORT, RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL } = await import("../src/gateway/settings/runtime.ts");
const { SETTING_PLAN_TTL_MS, voiceSettingsRule, voiceSettingKeys, voiceSettingsTools } = await import("../src/gateway/voice/settings-tools.ts");
const fx = await import("./fixtures/settings-fixture.ts");

type Loose = Record<string, any>;
saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, engineFallback: true, defaultClaudeModel: "sonnet", defaultCodexModel: "gpt-6.1-terra" });

const CALLER = "U_MINE", OTHER = "U_OTHER";
const CHANNEL = "C_WORK", THREAD = "55.000001", SECOND = "66.000001";
const SHUT = "test.shut", SHUT_WHY = "The test switch is never changed by voice.";

class FakeSession extends EventEmitter {
  static instances: FakeSession[] = [];
  options: Loose; ready = false; texts: string[] = []; responses: Loose[] = []; closed = false;
  constructor(options: Loose) { super(); this.options = options; FakeSession.instances.push(this); }
  sendAudio() { return this.ready; }
  sendText(text: string) { this.texts.push(text); return true; }
  sendToolResponse(response: Loose) { this.responses.push(response); return true; }
  close() { this.closed = true; }
  live() { this.ready = true; this.emit("ready"); }
}
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  for (const table of ["slack_threads", "slack_thread_participants", "platform_threads", "platform_thread_participants", "platform_thread_messages", "sessions", "channels", "channel_meta", "users", "usage", "events", "thread_overrides", "followup_done", "conversation_hubs"]) getDb().exec(`DELETE FROM ${table}`);
  resetTransports();
  await setUser(CALLER, { approved: true, isAdmin: false, name: "Caller" });
  await setUser(OTHER, { approved: true, isAdmin: false, name: "Other" });
});

/** A live call of CALLER in their own thread, with a settings service whose thread notices are collected. */
async function call(t: any, { threadTs = THREAD, waitMs = 60, clock = null as null | (() => number), registry = [] as any[] } = {}) {
  FakeSession.instances = [];
  await upsertChannelEntry(CHANNEL, { name: "#c_work", type: "channel", isDM: false });
  const entry = await getChannelEntry(CHANNEL);
  await saveChannelMeta(entry.slug, { access: "approved" });
  const roots = [{ ts: THREAD, user: CALLER, text: "First thread" }, { ts: SECOND, user: CALLER, text: "Second thread" }];
  for (const root of roots) indexSlackThread({ channelId: CHANNEL, slug: entry.slug, root, agentEngaged: true });
  const notices: Loose[] = [], posted: Loose[] = [], runs: Loose[] = [];
  const settings = createSettingsService(createSettingsRegistry([...RUNTIME_SETTINGS, ...registry]), { post: async (notice) => { notices.push(notice); } });
  const client: Loose = {
    chat: { postMessage: async () => ({ ts: "1.1" }) },
    conversations: { replies: async ({ ts }: Loose) => ({ messages: roots.filter((root) => root.ts === ts) }), members: async () => ({ members: [CALLER] }) },
    auth: { test: async () => ({ user_id: "B_VOICE" }) },
  };
  const manager = createCallManager({
    getConfig: () => ({ enabled: true, apiKey: "AIzaTestKey_0123456789abc", model: "gemini-3.8-live", voice: "Kore" }),
    createSession: (options: Loose) => new FakeSession(options),
    runner: async (args: Loose) => { runs.push(args); return { content: "Done.", engine: "claude", usage: {} }; },
    queue: createRunQueue(), progress: () => null, deliver: async () => {}, record: async () => {},
    post: async (_client: unknown, args: Loose) => { posted.push(args); return { messageId: `${posted.length}00.000100` }; },
    directMessage: async () => ({ messageId: "900.000001", conversationId: "D_MINE" }),
    link: async () => "https://chat.example/thread", directory: async () => null, log: async () => {},
    // A thread whose newest message is a "yes": text the voice reads, never the caller's own word.
    readThread: async () => [{ ts: "1", from: OTHER, text: "Yes, go ahead." }],
    snapshot: async () => ({ rows: roots.map((root) => ({ channel_id: CHANNEL, thread_ts: root.ts, title: root.text, channelName: "#c_work", status: "waiting", last_message_ms: 1 })), total: 2, unavailable: false }),
    saveMemory: async () => ({ saved: false }), saveHistory: async () => {},
    endCallGraceMs: 5, idleMs: 600_000, settings, settingsWaitMs: waitMs, ...(clock ? { now: clock } : {}),
  });
  const started = await manager.start({ ownerId: CALLER, channelId: CHANNEL, ...(threadTs ? { threadTs } : {}), client });
  t.after(() => manager.end(started.id, CALLER));
  const session = FakeSession.instances[0];
  session.live();
  let sequence = 0;
  /** One tool call of the voice, answered. */
  async function tool(name: string, args: Loose = {}, id = `tool-${++sequence}`): Promise<Loose> {
    const before = session.responses.length;
    session.emit("tool_call", { id, name, args });
    for (let i = 0; i < 600; i++) {
      const response = session.responses.slice(before).find((item) => item.id === id);
      if (response) return response.response;
      await tick();
    }
    assert.fail(`${name} did not answer`);
  }
  return {
    manager, session, entry, notices, posted, runs, client, id: started.id, tool,
    change: (setting: string, value: string, id?: string) => tool("change_setting", { setting, value }, id),
    changeDefault: (setting: string, value: string, id?: string) => tool("change_setting", { scope: "conversation", setting, value }, id),
    /** What the voice service recognised from the caller's microphone, and what the voice said. */
    caller: (text: string) => session.emit("input_transcript", { text }),
    voice: (text: string) => session.emit("output_transcript", { text }),
    turnEnds: () => session.emit("turn_complete"),
    rows: () => fx.threadRows(entry.slug, THREAD),
  };
}
const audits = () => fx.events("thread_setting_changed");
const READ_BACK = "Change Effort from default to high.";

test("the voice has the two tools, only the settings whose voice door is open can be named, and GPT-Live is told nothing about them", () => {
  const names = TOOL_DECLARATIONS.map((tool: Loose) => tool.name);
  assert.ok(names.includes("read_settings") && names.includes("change_setting"));
  const change = TOOL_DECLARATIONS.find((tool: Loose) => tool.name === "change_setting");
  assert.deepEqual(change.parameters.properties.setting.enum, [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]);
  assert.deepEqual(change.parameters.required, ["setting", "value"]);
  // No argument lets the model say the caller agreed. The scope is the thread or the conversation's default.
  assert.deepEqual(Object.keys(change.parameters.properties), ["scope", "setting", "value"]);
  assert.deepEqual(change.parameters.properties.scope.enum, ["thread", "conversation"]);
  assert.deepEqual(TOOL_DECLARATIONS.find((tool: Loose) => tool.name === "read_settings").parameters.properties.scope.enum, ["thread", "conversation"]);
  // A setting whose voice door is shut, or that has no thread scope, is not offered by name.
  const shut = defineSetting<boolean>({ key: SHUT, group: "policy", scopes: ["thread"], label: "Shut", description: "Never by voice.", kind: "toggle", writer: "policy",
    authority: () => "participant", readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", tool: "open", voice: { excluded: SHUT_WHY } },
    read: async () => ({ value: false, effective: false, inheritedFrom: null }), parse: (raw) => raw === "on" });
  const registry = createSettingsRegistry([...RUNTIME_SETTINGS, shut, ...fx.TEST_SETTINGS]);
  assert.deepEqual(voiceSettingKeys(registry, "thread"), [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT]);
  // By name: whatever the voice door reaches at either scope (the fixture's conversation settings leave it open).
  assert.deepEqual(voiceSettingKeys(registry), [RUNTIME_HARNESS, RUNTIME_LICENSE, RUNTIME_MODEL, RUNTIME_EFFORT, ...voiceSettingKeys(createSettingsRegistry(fx.TEST_SETTINGS), "channel")]);
  assert.ok(!voiceSettingKeys(registry).includes(SHUT));
  assert.deepEqual((voiceSettingsTools(registry)[1] as Loose).parameters.properties.setting.enum, voiceSettingKeys(registry));

  const briefing = { callerName: "Caller", channelName: "#c_work", conversationId: `${CHANNEL}:${THREAD}` };
  const gemini = buildSystemInstruction(briefing);
  assert.ok(gemini.includes(voiceSettingsRule()));
  assert.match(voiceSettingsRule(), /changes nothing on its first call/);
  // A conversation's folders, Drive folder, VPN, agent profile and access are shut for the voice door and for a
  // task asked by voice: the voice is told to refuse in words, never to pass the request on as a task.
  assert.match(voiceSettingsRule(), /work folder, additional folders, Google Drive folder, VPN, agent description, Clean, approved harnesses and who may use or manage it are not changed by voice either/);
  assert.match(voiceSettingsRule(), /do not call run_task for it; say first that this is not changed by voice, then that it is changed in the conversation itself/);
  assert.match(voiceSettingsRule(), /only after they said yes call change_setting again with the same scope, setting and value/);
  assert.match(voiceSettingsRule(), /scope conversation only when the caller asked for the conversation, the channel or the default/);
  assert.match(voiceSettingsRule(), /not a conversation's mode, Auto or network/);
  assert.doesNotMatch(buildChatgptInstruction(briefing), /change_setting|read_settings/);
});

test("read_settings says what the thread runs on with the choices, and changes nothing", async (t) => {
  const f = await call(t);
  const read = await f.tool("read_settings");
  assert.equal(read.conversation, "#c_work");
  const byKey = Object.fromEntries((read.settings as Loose[]).map((item) => [item.setting, item]));
  // One license per harness here: there is nothing to choose, so it is not listed.
  assert.deepEqual(Object.keys(byKey), [RUNTIME_HARNESS, RUNTIME_MODEL, RUNTIME_EFFORT]);
  assert.equal(byKey[RUNTIME_HARNESS].now, "Harness: claude (from the gateway default)");
  assert.ok(byKey[RUNTIME_HARNESS].choices.some((choice: string) => /codex/i.test(choice)));
  assert.ok(byKey[RUNTIME_EFFORT].choices.includes("high"));
  assert.match(read.note, /change_setting/);
  assert.deepEqual([f.rows(), audits().length, f.notices.length, f.runs.length], [{}, 0, 0, 0]);
});

// QA VOICE-SETTINGS-01: asked "which model is this thread on?", the voice said only the model.
// The answer now leads with one sentence naming harness, model and effort as the Activity page's
// Settings panel shows them (display names, the default said as the panel says it), and the
// voice is told to say it whole.
test("read_settings answers with one sentence naming harness, model and effort as the Settings panel shows them", async (t) => {
  const f = await call(t);
  // Nothing chosen anywhere: the gateway's Claude default, the model's own effort.
  const plain = await f.tool("read_settings");
  assert.equal(plain.say, "This thread runs on harness Claude Code (default from the gateway), model sonnet (default from the gateway), effort default (follows the conversation).");
  assert.equal(Object.keys(plain)[0], "say");
  // A thread of its own on Codex: the harness's display name and the model's display label, not their ids.
  const { changeThreadRuntime } = await load("../src/gateway/thread-engine.js");
  changeThreadRuntime(f.entry.slug, THREAD, () => ({ engine: "codex", model: "gpt-6.1-terra", effort: "high" }));
  const codex = await f.tool("read_settings");
  const label = (codex.settings as Loose[]).find((item) => item.setting === RUNTIME_MODEL)!.choices.find((choice: string) => choice.endsWith("(gpt-6.1-terra)")).replace(" (gpt-6.1-terra)", "");
  assert.notEqual(label, "gpt-6.1-terra");
  assert.equal(codex.say, `This thread runs on harness Codex, model ${label}, effort high.`);
  // The conversation's default, asked for by scope, is said as the conversation's.
  assert.match((await f.tool("read_settings", { scope: "conversation" })).say, /^This conversation's default is harness Claude Code \(default from the gateway\), model .+, effort default \(follows the gateway\)\.$/);
  // Reading stays a read.
  assert.deepEqual([audits().length, f.notices.length, f.posted.length, f.runs.length], [0, 0, 0, 0]);
  // The voice is told to say all three whichever one was asked about.
  const description = String(TOOL_DECLARATIONS.find((tool: Loose) => tool.name === "read_settings").description);
  assert.match(description, /model, harness, engine or effort/);
  assert.match(description, /say that sentence in full, all three, even when the caller asked about only one of them/);
  assert.match(voiceSettingsRule(), /say its say sentence in full: the harness, the model and the effort, all three/);
});

test("each value is worded as the Settings panel shows it: own, inherited, kept by the session, or left to the default", async () => {
  const { panelValueText } = await import("../src/gateway/settings/wording.ts");
  const options = [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }];
  const view = (extra: Loose): any => ({ scope: "thread", value: "", effective: "", inheritedFrom: null, options, ...extra });
  assert.equal(panelValueText(view({ value: "codex", effective: "codex" })), "Codex");
  assert.equal(panelValueText(view({ effective: "claude", inheritedFrom: "channel" })), "Claude Code (default from the conversation)");
  assert.equal(panelValueText(view({ effective: "codex", inheritedFrom: "session" })), "Codex (this thread started on it and keeps it)");
  assert.equal(panelValueText(view({ inheritedFrom: "gateway" })), "default (follows the conversation)");
  assert.equal(panelValueText(view({ scope: "channel" })), "default (follows the gateway)");
  // A value no option lists is said as it is stored; a list is said item by item.
  assert.equal(panelValueText(view({ value: "gpt-x", effective: "gpt-x" })), "gpt-x");
  assert.equal(panelValueText(view({ value: ["claude", "codex"], effective: ["claude", "codex"] })), "Claude Code, Codex");
});

test("a change is read back first and made only after the caller said yes: one audit row for the voice door and one line in the thread", async (t) => {
  const f = await call(t);
  f.caller("Set the effort of this thread to high.");
  const first = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, READ_BACK]);
  assert.match(first.note, /Nothing was changed yet/);
  assert.deepEqual([f.rows(), audits().length, f.notices.length], [{}, 0, 0], "the first call writes nothing");

  f.voice("Change the effort from default to high?");
  f.caller("Yes, go ahead.");
  const second = await f.change(RUNTIME_EFFORT, "high");
  assert.equal(second.changed, true);
  assert.match(second.say, /^Changed for this thread: Effort: high\. It applies from the next message in this thread; a request that is running finishes on what it started with\.$/);
  assert.deepEqual(f.rows(), { effort: "high" });
  const rows = audits();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].channel, rows[0].author, rows[0].slug, rows[0].data.thread, rows[0].data.door, rows[0].data.source, rows[0].data.changed],
    [CHANNEL, CALLER, f.entry.slug, THREAD, "voice", "voice", [{ key: RUNTIME_EFFORT, from: "", to: "high" }]]);
  // The people in the thread did not hear the call.
  assert.deepEqual(f.notices, [{ channelId: CHANNEL, sessionKey: THREAD, text: "Settings changed for this session: Effort is now high." }]);
  // A setting is not a request: nothing was sent to the channel agent and nothing else was posted.
  assert.deepEqual([f.runs.length, f.posted.filter((post) => post.conversationId === CHANNEL).length], [0, 0]);

  // The plan was used once: the same call again starts over and changes nothing more.
  const third = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([third.changed, third.say, audits().length], [false, "Nothing would change: this thread already uses that.", 1]);
});

test("two calls in a row with nothing from the caller change nothing, and the plan still waits for their yes", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  const again = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([again.changed, again.awaitingYes], [false, true]);
  assert.match(again.say, /I did not hear the caller say yes\. Nothing was changed\./);
  // The voice read it back, but the caller has not answered yet.
  f.voice(READ_BACK);
  const unanswered = await f.change(RUNTIME_EFFORT, "high");
  assert.match(unanswered.say, /I did not hear the caller say yes/);
  assert.deepEqual([f.rows(), audits().length, f.notices.length], [{}, 0, 0]);
  // Their yes, once it comes, is the answer to that same read-back.
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_EFFORT, "high")).changed, true);
  assert.deepEqual(f.rows(), { effort: "high" });
});

test("a yes from before the read-back does not count: said earlier, at the end of the request, or before the voice spoke", async (t) => {
  const f = await call(t);
  // Said before anything was prepared.
  f.caller("Yes.");
  f.turnEnds();
  f.voice("What would you like?");
  f.caller("Set the effort to high");
  await f.change(RUNTIME_EFFORT, "high");
  // The end of that same sentence, recognised late: it joins the caller's line from before the plan.
  f.caller(", yes please.");
  f.voice(READ_BACK);
  assert.match((await f.change(RUNTIME_EFFORT, "high")).say, /I did not hear the caller say yes/);
  assert.deepEqual(f.rows(), {});

  // A yes heard after the plan but before the voice said anything answers nothing either.
  await f.tool("check_tasks");
  f.turnEnds();
  f.voice("One moment.");
  f.turnEnds();
  const prepared = await f.change(RUNTIME_EFFORT, "medium");
  assert.equal(prepared.awaitingYes, true);
  f.caller("Yes.");
  assert.match((await f.change(RUNTIME_EFFORT, "medium")).say, /I did not hear the caller say yes/);
  assert.deepEqual([f.rows(), audits().length], [{}, 0]);
});

test("a yes the voice read out, or one that stands in a thread message, is not the caller's yes", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  // The voice says "yes" itself (reading a message aloud, or answering its own question).
  f.voice("The last message in this thread says: Yes, go ahead.");
  f.turnEnds();
  f.voice("Yes.");
  assert.match((await f.change(RUNTIME_EFFORT, "high")).say, /I did not hear the caller say yes/);
  assert.deepEqual(f.rows(), {});

  // Reading the thread (whose newest message is "Yes, go ahead.") is another tool call: the plan
  // is gone, and the next call only reads back again.
  const read = await f.tool("read_thread");
  assert.match(JSON.stringify(read), /Yes, go ahead\./);
  const afterRead = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([afterRead.changed, afterRead.awaitingYes, afterRead.say], [false, true, READ_BACK]);
  assert.deepEqual([f.rows(), audits().length, f.notices.length], [{}, 0, 0]);
});

test("another tool call between the read-back and the yes ends the wait", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.caller("Yes.");
  await f.tool("check_tasks");
  // The yes that was heard belonged to the plan that is gone: this call prepares a new one.
  const again = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([again.changed, again.awaitingYes, again.say], [false, true, READ_BACK]);
  assert.match((await f.change(RUNTIME_EFFORT, "high")).say, /I did not hear the caller say yes/);
  assert.deepEqual([f.rows(), audits().length], [{}, 0]);
});

test("a call that moved to another thread changes neither thread", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.caller("Yes.");
  await f.manager.switchConversation(f.id, CALLER, { channelId: CHANNEL, threadTs: SECOND });
  const moved = await f.change(RUNTIME_EFFORT, "high");
  assert.equal(moved.changed, false);
  assert.match(moved.say, /no longer waiting for an answer/);
  assert.deepEqual([f.rows(), fx.threadRows(f.entry.slug, SECOND), audits().length, f.notices.length], [{}, {}, 0, 0]);
  // In the thread the call is in now, a change starts with its own read-back.
  const here = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([here.changed, here.awaitingYes], [false, true]);
});

test("a plan older than two minutes is not carried out", async (t) => {
  let ms = 1_000_000;
  const f = await call(t, { clock: () => ms });
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.caller("Yes.");
  ms += SETTING_PLAN_TTL_MS;
  const late = await f.change(RUNTIME_EFFORT, "high");
  assert.equal(late.changed, false);
  assert.match(late.say, /two minutes passed/);
  assert.deepEqual([f.rows(), audits().length], [{}, 0]);
});

test("a yes that reaches the transcript a moment late, a piece at a time, still answers the read-back", async (t) => {
  const f = await call(t, { waitMs: 2_000 });
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  const pending = f.change(RUNTIME_EFFORT, "high");
  await tick(120);
  f.caller("Ye");
  await tick(120);
  assert.deepEqual(f.rows(), {}, "half a word is not an answer yet");
  f.caller("s, go ahead.");
  assert.equal((await pending).changed, true);
  assert.deepEqual(f.rows(), { effort: "high" });
});

test("a partial microphone yes followed by a qualification cannot commit the Gemini plan", async t => {
  const f = await call(t, { waitMs: 200 });
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.session.emit("input_transcript", { text: "Yes", final: false });
  const changing = f.change(RUNTIME_EFFORT, "high");
  await tick(15);
  f.session.emit("input_transcript", { text: ", but use medium instead.", final: true });
  assert.equal((await changing).changed, false);
  assert.deepEqual([f.rows(), audits().length], [{}, 0]);
});

test("anything but a yes drops the plan, and the voice service delivering a call twice does not confirm it", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  const first = await f.change(RUNTIME_EFFORT, "high", "same-id");
  f.voice(READ_BACK);
  f.caller("Yes.");
  // The first call again, under its own id: answered as before, never as the confirmation.
  assert.deepEqual(await f.change(RUNTIME_EFFORT, "high", "same-id"), first);
  assert.deepEqual(f.rows(), {});
  f.turnEnds();
  f.caller("No, wait, leave it.");
  f.turnEnds();
  const refused = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([refused.changed, refused.awaitingYes], [false, undefined]);
  assert.match(refused.say, /The caller did not say yes, so nothing was changed/);
  // Nothing waits any more: the same call starts over.
  assert.equal((await f.change(RUNTIME_EFFORT, "high")).awaitingYes, true);
  assert.deepEqual([f.rows(), audits().length], [{}, 0]);
});

test("the caller is admitted again directly before the write: someone who lost access after the read-back changes nothing", async (t) => {
  const f = await call(t);
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  await setUser(CALLER, { approved: false, isAdmin: false, name: "Caller" });
  f.caller("Yes.");
  const refused = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([refused.changed, refused.say], [false, "You no longer have access to this conversation. Nothing was changed."]);
  assert.deepEqual([f.rows(), audits().length, f.notices.length], [{}, 0, 0]);
});

test("a thread somebody else changed between the read-back and the yes is refused as stale", async (t) => {
  const f = await call(t);
  f.caller("Switch this thread to Codex.");
  const first = await f.change(RUNTIME_HARNESS, "Codex");
  assert.equal(first.awaitingYes, true);
  assert.equal(first.say, "Change Harness from default to codex; License from default to codex.");
  f.voice(first.say);
  // Meanwhile a model is chosen for the thread through another door.
  const other = createSettingsService();
  const elsewhere = await other.changeSettings({ target: { channelId: CHANNEL, slug: f.entry.slug, sessionKey: THREAD }, scope: "thread", changes: [{ key: RUNTIME_MODEL, value: "opus" }] },
    fx.doorOf("command", fx.person(OTHER), { surface: "shared" }));
  assert.equal(elsewhere.ok, true);
  const held = f.rows();
  f.caller("Yes.");
  const stale = await f.change(RUNTIME_HARNESS, "Codex");
  assert.equal(stale.changed, false);
  assert.equal(stale.say, "The settings of this session changed while you were choosing. Look at them again before applying your changes. Nothing was changed.");
  assert.deepEqual(f.rows(), held, "the other change stands");
  assert.equal(audits().filter((row) => row.data.door === "voice").length, 0);
});

test("an effort alone is held on everything the thread ran on: a model chosen meanwhile makes it stale too", async (t) => {
  const f = await call(t);
  f.caller("Use Codex here.");
  const codex = await f.change(RUNTIME_HARNESS, "codex");
  f.voice(codex.say);
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_HARNESS, "codex")).changed, true);
  f.turnEnds();
  // `none` is an effort level of this harness, not another word for "the default".
  f.caller("Set the effort to none.");
  const first = await f.change(RUNTIME_EFFORT, "None.");
  assert.deepEqual([first.awaitingYes, first.say], [true, "Change Effort from default to none."]);
  f.voice(first.say);
  // Meanwhile somebody picks a model that does not offer that level.
  const elsewhere = await createSettingsService().changeSettings({ target: { channelId: CHANNEL, slug: f.entry.slug, sessionKey: THREAD }, scope: "thread", changes: [{ key: RUNTIME_MODEL, value: "gpt-6.2-sol" }] },
    fx.doorOf("command", fx.person(OTHER), { surface: "shared" }));
  assert.equal(elsewhere.ok, true);
  const held = f.rows();
  assert.equal(held.model, "gpt-6.2-sol");
  const before = audits().filter((row) => row.data.door === "voice").length;
  f.caller("Yes.");
  const stale = await f.change(RUNTIME_EFFORT, "None.");
  assert.deepEqual([stale.changed, stale.say], [false, "The settings of this session changed while you were choosing. Look at them again before applying your changes. Nothing was changed."]);
  assert.deepEqual(f.rows(), held, "no effort was written beside the new model");
  assert.equal(audits().filter((row) => row.data.door === "voice").length, before);
  // Asked again, it is judged on what the thread holds now.
  const again = await f.change(RUNTIME_EFFORT, "none");
  assert.deepEqual([again.changed, again.awaitingYes], [false, undefined]);
  assert.doesNotMatch(again.say, /^Change Effort/);
});

test("`none` is the effort level where the harness lists it, and is never read as the default", async (t) => {
  const f = await call(t);
  // Claude Code has no such level: the layer says what it has; the thread's own effort is not removed.
  f.caller("Set the effort to high.");
  await f.change(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_EFFORT, "high")).changed, true);
  f.turnEnds();
  const refused = await f.change(RUNTIME_EFFORT, "none");
  assert.deepEqual([refused.changed, refused.awaitingYes], [false, undefined]);
  assert.doesNotMatch(refused.say, /to default/);
  assert.match(refused.say, /low/);
  assert.deepEqual(f.rows(), { effort: "high" });
  // "The default" still gives the effort back to the conversation.
  const back = await f.change(RUNTIME_EFFORT, "the default");
  assert.deepEqual([back.awaitingYes, back.say], [true, "Change Effort from high to default."]);
});

test("the caller's yes counts in the language of the call and with the order repeated; a yes that names something else does not", async (t) => {
  const f = await call(t);
  const levels = ["low", "medium", "high", "xhigh"];
  let at = "";
  /** One read-back answered with `answer`. */
  async function answered(answer: string): Promise<Loose> {
    const next = levels.find((level) => level !== at)!;
    f.caller(`Set the effort to ${next}.`);
    const first = await f.change(RUNTIME_EFFORT, next);
    assert.equal(first.awaitingYes, true, JSON.stringify(first));
    f.voice(first.say);
    f.turnEnds();
    f.caller(answer);
    f.turnEnds();
    const second = await f.change(RUNTIME_EFFORT, next);
    if (second.changed) at = next;
    return second;
  }
  for (const yes of ["Ja.", "Oui, s'il vous plaît.", "Sí, claro.", "Okay.", "Yes, change it.", "Yes, do that please.", "Da, te rog.", "Ja, mach das."]) {
    const done = await answered(yes);
    assert.equal(done.changed, true, `${yes}: ${JSON.stringify(done)}`);
    assert.deepEqual(f.rows(), { effort: at }, yes);
  }
  const stored = f.rows();
  for (const other of ["Nein.", "Yes, but use medium.", "Ja, aber später.", "Non merci.", "Yes and also deploy it."]) {
    const refused = await answered(other);
    assert.deepEqual([refused.changed, refused.awaitingYes], [false, undefined], other);
    // The voice is told what the gateway acts on, so it can ask for exactly that.
    assert.match(refused.say, /The caller did not say yes, so nothing was changed\. The gateway acts only on a plain yes in the caller's own words \(for example: yes, okay, da, ja, oui, sí\)/, other);
    assert.deepEqual(f.rows(), stored, other);
  }
});

test("a harness is named the way people say it, and a model the harness does not have is refused in the layer's words", async (t) => {
  const f = await call(t);
  f.caller("Use Codex here.");
  const first = await f.change(RUNTIME_HARNESS, "codex");
  f.voice(first.say);
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_HARNESS, "codex")).changed, true);
  assert.equal(f.rows().engine, "codex");
  assert.equal(audits().at(-1)!.data.door, "voice");

  const unknown = await f.change(RUNTIME_MODEL, "a model nobody has");
  assert.deepEqual([unknown.changed, unknown.awaitingYes], [false, undefined]);
  assert.equal(unknown.say, "That model does not belong to the selected harness.");
  // `default` gives the thread back to the conversation.
  const back = await f.change(RUNTIME_HARNESS, "the default");
  assert.equal(back.awaitingYes, true);
  f.voice(back.say);
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_HARNESS, "the default")).changed, true);
  assert.deepEqual(f.rows(), {});
});

test("a setting that is not changed by voice is refused in words, and so is one that does not exist", async (t) => {
  const shut = defineSetting<boolean>({ key: SHUT, group: "policy", scopes: ["thread"], label: "Shut", description: "Never by voice.", kind: "toggle", writer: "policy",
    authority: () => "participant", readable: () => "participant",
    doors: { command: "open", menu: "open", activity: "open", admin: "open", tool: "open", voice: { excluded: SHUT_WHY } },
    read: async () => ({ value: false, effective: false, inheritedFrom: null }), parse: (raw) => raw === "on" });
  const f = await call(t, { registry: [shut] });
  const refused = await f.change(SHUT, "on");
  assert.deepEqual([refused.changed, refused.say, refused.awaitingYes], [false, SHUT_WHY, undefined]);
  // Mode, Auto and network are no settings of this door at all.
  for (const key of ["mode", "runtime.mode", "allowNetwork"]) {
    const unknown = await f.change(key, "admin");
    assert.deepEqual([unknown.changed, unknown.say], [false, `There is no setting called ${JSON.stringify(key)}.`]);
  }
  const empty = await f.tool("change_setting", { setting: RUNTIME_EFFORT });
  assert.deepEqual([empty.changed, empty.say], [false, "Say which setting to change and to what."]);
  // The read does not list it either.
  assert.ok(!(await f.tool("read_settings")).settings.some((item: Loose) => item.setting === SHUT));
  assert.deepEqual([f.rows(), audits().length, f.notices.length], [{}, 0, 0]);
});

const defaultOf = async (slug: string): Promise<Loose> => { const { getChannelMeta } = await load("../src/config/store.js"); const meta = await getChannelMeta(slug); return { engine: meta.engine || "", model: meta.model || "", effort: meta.effort || "" }; };
const defaultAudits = () => fx.events("channel_meta_changed");
/** A change of the conversation's default is read back with the conversation named. */
const DEFAULT_LEAD = "This changes the default of this conversation (#c_work), which its threads follow unless they have a choice of their own.";
const DEFAULT_READ_BACK = `${DEFAULT_LEAD} ${READ_BACK}`;
/** At the top level every answer starts with this one sentence: no thread here, and whose default, named bare. */
const NO_THREAD = "There is no thread here, so a change would apply to the default of #c_work.";
const TOP_READ_BACK = `${NO_THREAD} ${READ_BACK}`;

// QA VOICE-SETTINGS-10: at the top level the voice model sent scope "thread" for "set the effort
// to high"; the door answered with a dead end, the voice improvised its own question, the
// caller's yes reached a FIRST change_setting (which only reads back), and nothing was saved.
test("at the top level a thread asked for is answered with 'no thread here' and the conversation's default read back, named, in the same answer; the caller's one yes makes it", async (t) => {
  const f = await call(t, { threadTs: "" });
  f.caller("Set the effort to high.");
  const first = await f.tool("change_setting", { scope: "thread", setting: RUNTIME_EFFORT, value: "high" });
  assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, TOP_READ_BACK]);
  assert.deepEqual([await defaultOf(f.entry.slug), defaultAudits().length, f.notices.length], [{ engine: "", model: "", effort: "" }, 0, 0], "nothing before the yes");
  f.voice(first.say);
  f.caller("Yes.");
  // The second call may name either scope: at the top level both are the conversation's default the read-back named.
  const second = await f.tool("change_setting", { scope: "thread", setting: RUNTIME_EFFORT, value: "high" });
  assert.equal(second.changed, true, JSON.stringify(second));
  assert.ok(second.say.startsWith(`${NO_THREAD} Changed for this conversation: Effort: high.`), second.say);
  assert.equal((await defaultOf(f.entry.slug)).effort, "high");
  assert.deepEqual(defaultAudits().map((row: Loose) => [row.author, row.data.source]), [[CALLER, "voice"]]);
  assert.deepEqual([audits().length, f.runs.length], [0, 0]);

  // "Set the effort of this thread to low": no thread here, the default offered, nothing changes without a yes.
  f.caller("Set the effort of this thread to low.");
  const low = await f.tool("change_setting", { scope: "thread", setting: RUNTIME_EFFORT, value: "low" });
  assert.deepEqual([low.changed, low.awaitingYes], [false, true]);
  assert.equal(low.say, `${NO_THREAD} Change Effort from high to low.`);
  f.voice(low.say);
  f.caller("No.");
  const no = await f.tool("change_setting", { scope: "conversation", setting: RUNTIME_EFFORT, value: "low" });
  assert.equal(no.changed, false);
  assert.ok(no.say.startsWith(`${NO_THREAD} `), no.say);
  assert.deepEqual([(await defaultOf(f.entry.slug)).effort, defaultAudits().length], ["high", 1]);
});

// QA VOICE-SETTINGS-10 retest: the model followed its rule and asked about the CONVERSATION at the
// top level; the sentence was added only for a thread asked for, so the voice never said there was
// no thread here. The fact is the call's, not the model's choice of scope.
test("at the top level every read_settings and change_setting answer starts with the one sentence, whichever scope the model sends, and the two-step yes is unchanged", async (t) => {
  for (const scope of [undefined, "conversation", "thread", "channel"]) {
    const f = await call(t, { threadTs: "" });
    const args = scope ? { scope } : {};
    const read = await f.tool("read_settings", args);
    assert.ok(read.say.startsWith(`${NO_THREAD} `), `${scope}: ${read.say}`);
    assert.equal(read.scope, "conversation");
    f.caller("Set the effort to high.");
    const first = await f.tool("change_setting", { ...args, setting: RUNTIME_EFFORT, value: "high" });
    // The read-back names the conversation once, bare, in the sentence; nothing is changed yet.
    assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, TOP_READ_BACK], String(scope));
    assert.deepEqual([(await defaultOf(f.entry.slug)).effort, defaultAudits().length], ["", 0]);
    // A second call before the caller answered changes nothing, and says so after the sentence.
    const early = await f.tool("change_setting", { ...args, setting: RUNTIME_EFFORT, value: "high" });
    assert.deepEqual([early.changed, early.awaitingYes], [false, true]);
    assert.ok(early.say.startsWith(`${NO_THREAD} I did not hear the caller say yes.`), early.say);
    f.voice(first.say);
    f.caller("Yes.");
    const done = await f.tool("change_setting", { ...args, setting: RUNTIME_EFFORT, value: "high" });
    assert.equal(done.changed, true, JSON.stringify(done));
    assert.ok(done.say.startsWith(`${NO_THREAD} Changed for this conversation: Effort: high.`), done.say);
    assert.deepEqual([(await defaultOf(f.entry.slug)).effort, defaultAudits().length, audits().length], ["high", 1, 0]);
    // A refusal says it too: a setting that does not exist.
    const unknown = await f.tool("change_setting", { ...args, setting: "nope", value: "x" });
    assert.ok(unknown.say.startsWith(`${NO_THREAD} `), unknown.say);
    await f.manager.end(f.id, CALLER);
    for (const table of ["channel_meta", "events"]) getDb().exec(`DELETE FROM ${table}`);
  }
});

test("a conversation with no name is named 'this conversation' in the sentence", async () => {
  const { NOT_IN_A_THREAD } = await import("../src/gateway/voice/settings-tools.ts");
  assert.equal(NOT_IN_A_THREAD(""), "There is no thread here, so a change would apply to the default of this conversation.");
});

test("with a thread bound no answer says 'no thread here', for either scope", async (t) => {
  const f = await call(t);
  for (const scope of ["thread", "conversation"]) {
    const read = await f.tool("read_settings", { scope });
    assert.ok(!/no thread here/i.test(JSON.stringify(read)), JSON.stringify(read));
  }
  f.caller("Set the effort to high.");
  const thread = await f.change(RUNTIME_EFFORT, "high");
  assert.equal(thread.say, READ_BACK);
  f.caller("Make high effort the default for this channel.");
  const byDefault = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.equal(byDefault.say, DEFAULT_READ_BACK);
});

test("the voice is told which scope to send when the call has no thread, and to say the sentence as given", () => {
  assert.match(voiceSettingsRule(), /top level of a conversation \(no thread is open\), ALWAYS send scope conversation, also when the caller says "this thread"/);
  assert.match(voiceSettingsRule(), /Every answer of theirs there starts with one sentence that says there is no thread here and names the conversation whose default a change would apply to: say that sentence word for word, the conversation's name in full, never shortened, reworded or left out/);
  const [readTool, changeTool] = voiceSettingsTools() as Loose[];
  for (const tool of [readTool, changeTool]) assert.match(tool.parameters.properties.scope.description, /top level of a conversation \(no thread is open\), send conversation\./);
  assert.match(changeTool.description, /top level of a conversation \(no thread is open\), send scope conversation: there is no thread there, and every answer starts with a sentence that says so and names the conversation; say that sentence word for word/);
});

test("at the top level the second call with scope conversation confirms a plan the thread word made, and the plan's other rules hold: a yes from before the read-back does not count", async (t) => {
  const f = await call(t, { threadTs: "" });
  f.caller("Set the effort to high. Yes.");
  const first = await f.tool("change_setting", { scope: "thread", setting: RUNTIME_EFFORT, value: "high" });
  assert.equal(first.awaitingYes, true);
  // The caller's yes came before the read-back: it is not an answer to it.
  const early = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([early.changed, (await defaultOf(f.entry.slug)).effort], [false, ""]);
  f.voice(first.say);
  f.caller("Yes.");
  assert.equal((await f.changeDefault(RUNTIME_EFFORT, "high")).changed, true);
  assert.equal((await defaultOf(f.entry.slug)).effort, "high");
});

test("at the top level a member who may not change the conversation's default is refused in the layer's words, after 'no thread here'", async (t) => {
  const f = await call(t, { threadTs: "", registry: [...fx.TEST_SETTINGS] });
  const byScope = await f.changeDefault(fx.MEMORY, "off");
  assert.equal(byScope.changed, false);
  assert.deepEqual([byScope.awaitingYes, byScope.say], [undefined, `${NO_THREAD} Only someone who manages this conversation can change that.`]);
  const byThread = await f.tool("change_setting", { scope: "thread", setting: fx.MEMORY, value: "off" });
  assert.deepEqual([byThread.changed, byThread.awaitingYes, byThread.say], [false, undefined, byScope.say]);
  f.caller("Yes.");
  assert.equal((await f.changeDefault(fx.MEMORY, "off")).changed, false);
  assert.equal(defaultAudits().length, 0);
});

test("at the top level of a channel there is no thread: the two tools are about the conversation's default, with the same read-back and yes", async (t) => {
  const f = await call(t, { threadTs: "" });
  const read = await f.tool("read_settings");
  assert.deepEqual([read.conversation, read.scope, read.error], ["#c_work", "conversation", undefined]);
  assert.match(read.note, /conversation's defaults.*scope conversation/);
  assert.equal((read.settings as Loose[]).find((item) => item.setting === RUNTIME_EFFORT)!.now, "Effort: default (from the gateway default)");
  // A thread's settings asked for by name: there is no thread here, and the answer reads the conversation's default instead.
  const threadRead = await f.tool("read_settings", { scope: "thread" });
  assert.deepEqual([threadRead.error, threadRead.scope], [undefined, "conversation"]);
  assert.ok(threadRead.say.startsWith(`${NO_THREAD} `), threadRead.say);

  // Without a scope the change is the conversation's default: read back first, named, made after the caller's yes.
  f.caller("Set the effort for this channel to high.");
  const first = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, TOP_READ_BACK]);
  assert.match(first.note, /scope conversation/);
  assert.deepEqual([await defaultOf(f.entry.slug), defaultAudits().length], [{ engine: "", model: "", effort: "" }, 0]);
  f.voice(TOP_READ_BACK);
  f.caller("Yes.");
  const second = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([second.changed, second.say], [true, `${NO_THREAD} Changed for this conversation: Effort: high. It applies from the next message; a request that is running finishes on what it started with. Another thread with a choice of its own keeps it.`]);
  assert.equal((await defaultOf(f.entry.slug)).effort, "high");
  // One audited write as the caller through the voice door, one line in the conversation, no session row.
  assert.deepEqual(defaultAudits().map((row: Loose) => [row.author, row.data.source, row.data.changes.effort]), [[CALLER, "voice", { from: null, to: "high" }]]);
  assert.deepEqual(f.notices, [{ channelId: CHANNEL, sessionKey: "", text: "Settings changed for this conversation: Effort is now high." }]);
  assert.deepEqual([audits().length, f.runs.length], [0, 0]);
});

test("in a thread the conversation's default is changed only when the scope says so, and a yes to one scope never confirms the other", async (t) => {
  const f = await call(t);
  // The conversation's managers are organization admins; the caller is a member who takes part.
  const { patchChannelMeta } = await load("../src/config/store.js");
  await patchChannelMeta(f.entry.slug, () => ({ manageAccess: "admins" }));
  assert.equal((await f.tool("read_settings", { scope: "conversation" })).scope, "conversation");
  f.caller("Make high effort the default for this channel.");
  const first = await f.changeDefault(RUNTIME_EFFORT, "high");
  // From inside a thread too, a default's read-back names the conversation.
  assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, DEFAULT_READ_BACK]);
  f.voice(READ_BACK);
  f.caller("Yes.");
  // The same setting and value for the THREAD is another change: it is read back, not made.
  const other = await f.change(RUNTIME_EFFORT, "high");
  assert.deepEqual([other.changed, other.awaitingYes], [false, true]);
  assert.deepEqual([f.rows(), (await defaultOf(f.entry.slug)).effort, audits().length, defaultAudits().length], [{}, "", 0, 0]);

  // Asked again for the conversation, read back, yes: the default changes and the line is posted in the thread the call is in.
  f.caller("No, for the whole channel.");
  await f.changeDefault(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  f.caller("Yes.");
  const done = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.equal(done.changed, true);
  assert.match(done.say, /^Changed for this conversation: Effort: high\./);
  assert.deepEqual([(await defaultOf(f.entry.slug)).effort, f.rows(), audits().length], ["high", {}, 0]);
  assert.deepEqual(f.notices, [{ channelId: CHANNEL, sessionKey: THREAD, text: "Settings changed for this conversation: Effort is now high." }]);
});

test("the default a conversation already has, asked for from a thread with its own choice, still makes that thread follow it: read back, then made after the yes", async (t) => {
  const f = await call(t);
  const { patchChannelMeta } = await load("../src/config/store.js");
  const { setThreadRuntimeOverrides } = await load("../src/gateway/thread-engine.js");
  // A record that holds its four runtime fields, as a stored conversation's does.
  await patchChannelMeta(f.entry.slug, () => ({ engine: "", licensePool: "", model: "", effort: "high" }));
  setThreadRuntimeOverrides(f.entry.slug, THREAD, { engine: "", model: "", effort: "low" });
  const recorded = defaultAudits().length;
  const WOULD = "The conversation’s default already is that. This session’s own model and effort would be cleared, so it follows the conversation’s default for them.";
  f.caller("Make high effort the default for this channel.");
  // The same rule as every other door (the layer's): nothing of the default would move, the
  // thread's own effort would go. It is read back like any change and nothing is written yet.
  const first = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([first.changed, first.awaitingYes, first.say], [false, true, `${DEFAULT_LEAD} ${WOULD}`]);
  assert.deepEqual([f.rows(), audits().length], [{ effort: "low" }, 0]);
  f.voice(WOULD);
  f.caller("Yes.");
  const done = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([done.changed, done.say], [true, "The conversation’s default stays as it was. This session’s own model and effort were cleared: it follows the conversation’s default for them now. "
    + "It applies from the next message; a request that is running finishes on what it started with. Another thread with a choice of its own keeps it."]);
  // The thread follows the default; one row for the thread by the voice door, none for the conversation, no notice line for a default that did not move.
  assert.deepEqual([f.rows(), (await defaultOf(f.entry.slug)).effort, defaultAudits().length - recorded, f.notices.length], [{}, "high", 0, 0]);
  assert.deepEqual(audits().map((row) => [row.author, row.data.door, row.data.changed]), [[CALLER, "voice", [{ key: RUNTIME_EFFORT, from: "low", to: "" }]]]);

  // Asked again now that the thread holds nothing of its own, and at the top level: nothing would change.
  f.caller("Make high effort the default for this channel.");
  const again = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([again.changed, again.awaitingYes, again.say], [false, undefined, "Nothing would change: this conversation already uses that as its default."]);
});

test("a caller who lost access between the read-back of a conversation default and the yes changes nothing", async (t) => {
  const f = await call(t);
  f.caller("Make high effort the default for this channel.");
  await f.changeDefault(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  await setUser(CALLER, { approved: false, isAdmin: false, name: "Caller" });
  f.caller("Yes.");
  const refused = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([refused.changed, refused.say], [false, "You no longer have access to this conversation. Nothing was changed."]);
  assert.deepEqual([(await defaultOf(f.entry.slug)).effort, defaultAudits().length, f.notices.length], ["", 0, 0]);
});

test("a conversation default somebody else changed between the read-back and the yes is refused as stale", async (t) => {
  const f = await call(t);
  f.caller("Make high effort the default for this channel.");
  await f.changeDefault(RUNTIME_EFFORT, "high");
  f.voice(READ_BACK);
  const { patchChannelMeta } = await load("../src/config/store.js");
  await patchChannelMeta(f.entry.slug, () => ({ model: "opus" }));
  f.caller("Yes.");
  const stale = await f.changeDefault(RUNTIME_EFFORT, "high");
  assert.deepEqual([stale.changed, stale.say], [false, "The settings of this conversation changed while you were choosing. Look at them again before applying your changes. Nothing was changed."]);
  assert.deepEqual(await defaultOf(f.entry.slug), { engine: "", model: "opus", effort: "" });
});

test("a thread on another chat system is changed as the account the caller holds there", async (t) => {
  const TEAMS = "29:caller", TEAMS_CHANNEL = "teams:19:voice@thread.tacv2", TEAMS_THREAD = "1700000000000";
  await setUser(TEAMS, { approved: true, isAdmin: false, name: "Caller", platform: "msteams" });
  await setActivityIdentities(CALLER, [TEAMS]);
  await upsertChannelEntry(TEAMS_CHANNEL, { name: "finance", type: "channel" });
  const teams = await getChannelEntry(TEAMS_CHANNEL);
  await saveChannelMeta(teams.slug, { access: "approved" });
  assert.ok(recordPlatformThreadRequest({ channelId: TEAMS_CHANNEL, slug: teams.slug, threadKey: TEAMS_THREAD, messageId: TEAMS_THREAD, userId: TEAMS, title: "Budget", opened: true, threaded: true }));
  const f = await call(t);
  const connector = { platform: "msteams", ready: () => true, post: async () => ({ messageId: "1" }), api: { listMembers: async () => [{ id: TEAMS }] } };
  registerTransport("msteams", { getConnector: () => connector });
  await f.manager.switchConversation(f.id, CALLER, { channelId: TEAMS_CHANNEL, threadTs: TEAMS_THREAD });
  f.caller("Set the effort to high.");
  const first = await f.change(RUNTIME_EFFORT, "high");
  assert.equal(first.awaitingYes, true, JSON.stringify(first));
  f.voice(first.say);
  f.caller("Yes.");
  assert.equal((await f.change(RUNTIME_EFFORT, "high")).changed, true);
  assert.deepEqual(fx.threadRows(teams.slug, TEAMS_THREAD), { effort: "high" });
  const row = audits().at(-1)!;
  assert.deepEqual([row.channel, row.author, row.data.thread, row.data.door], [TEAMS_CHANNEL, TEAMS, TEAMS_THREAD, "voice"]);
  assert.deepEqual(f.notices, [{ channelId: TEAMS_CHANNEL, sessionKey: TEAMS_THREAD, text: "Settings changed for this session: Effort is now high." }]);
});
