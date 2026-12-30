// The command registry (src/gateway/commands.ts) and the one control-command list
// (src/gateway/command-names.ts) every transport's routing pattern is derived from.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { COMMANDS, createCommandRegistry, defineCommand, parseCommandText } = await import("../src/gateway/commands.ts");
const { CONTROL_COMMAND, CONTROL_COMMAND_NAMES, CONTROL_COMMANDS, SESSION_SCOPED_CONTROL_COMMAND, SLACK_PIPELINE_COMMAND_NAMES, commandPattern, controlCommandPattern } = await import("../src/gateway/command-names.ts");
const { parseSlashCommand } = await import("../src/slack/message-normalize.js");
const { HOME_COMMAND, PENDING_COMMAND, PERSONAL_COMMAND } = await import("../src/gateway/personal-commands.ts");
const { GOOGLE_CHAT_CONTROL_COMMAND, GOOGLE_CHAT_QUEUED_COMMAND } = await import("../src/platforms/googlechat/events.js");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { slackCommandReplyText } = await import("../src/slack/command-replies.ts");
type CommandContext = import("../src/gateway/commands.ts").CommandContext;
type CommandReply = import("../src/gateway/commands.ts").CommandReply;
type SessionLane = import("../src/gateway/commands.ts").SessionLane;

const context = (over: Partial<CommandContext> = {}): CommandContext => ({ intake: "platform-ingest", channelId: "teams:registry", slug: "registry", sessionKey: "s", actor: "u", isAdmin: false, meta: {}, ...over });
const collect = () => { const replies: CommandReply[] = []; return { replies, emit: async (reply: CommandReply) => { replies.push(reply); } }; };

test("the registry declares each migrated command once, with where it is served", () => {
  const both = ["slack-pipeline", "platform-ingest"], ingest = ["platform-ingest"];
  assert.deepEqual(COMMANDS.commands.map((command) => [command.name, command.aliases || [], command.control, command.may, command.intakes]), [
    ["help", [], true, "participant", both],
    ["status", [], true, "participant", ingest],
    ["tasks", [], true, "participant", both],
    ["context", [], true, "participant", both],
    ["compact", [], false, "participant", both],
    ["loop", [], true, "participant", both],
    ["btw", [], true, "participant", both],
    ["goal", [], true, "participant", both],
    ["persistent", [], true, "participant", both],
    ["doctor", [], true, "participant", both],
    ["memory", [], true, "participant", both],
    ["usage", [], true, "participant", both],
    ["mcp", [], true, "participant", both],
    ["skills", [], true, "participant", both],
    ["rewind", [], true, "participant", both],
    ["plan", [], false, "participant", both],
    ["learn", [], false, "participant", both],
    ["stop", ["cancel"], true, "participant", ingest],
    ["clear", [], true, "participant", both],
    ["model", [], true, "participant", both],
    ["license", [], true, "participant", both],
    ["effort", [], true, "participant", both],
    ["harnesses", [], true, "participant", both],
    ["resume", [], true, "participant", both],
    ["menu", [], true, "participant", both],
    ["delete", [], true, "admin", both],
    ["clean", [], false, "admin", both],
    // The settings definitions' own commands (src/gateway/settings/setting-commands.ts).
    ["mode", [], true, "participant", both],
    ["auto", [], true, "participant", both],
    ["clean-mode", ["lean"], true, "participant", both],
    ["network", [], true, "participant", both],
    ["workdir", [], true, "participant", both],
    ["folders", [], true, "participant", both],
    ["drive", [], true, "participant", both],
    ["agent-description", [], true, "participant", both],
    ["agent-examples", [], true, "participant", both],
    ["agent-hidden", [], true, "participant", both],
    ["vpn", [], true, "participant", both],
  ]);
  assert.deepEqual(COMMANDS.served("platform-ingest"), ["help", "status", "tasks", "context", "compact", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "plan", "learn", "stop", "clear", "model", "license", "effort", "harnesses", "resume", "menu", "delete", "clean", "mode", "auto", "clean-mode", "network", "workdir", "folders", "drive", "agent-description", "agent-examples", "agent-hidden", "vpn"]);
  assert.deepEqual(COMMANDS.served("slack-pipeline"), ["help", "tasks", "context", "compact", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "plan", "learn", "clear", "model", "license", "effort", "harnesses", "resume", "menu", "delete", "clean", "mode", "auto", "clean-mode", "network", "workdir", "folders", "drive", "agent-description", "agent-examples", "agent-hidden", "vpn"]);
  // Slack tells a typed command from a prompt by name before the core is loaded: the list it
  // reads is the one the registry is checked against when it loads (command-names.ts). A
  // message-stage command (`/clean`) is read from the request instead, never by its name.
  const slackNames = COMMANDS.served("slack-pipeline")
    .map((name) => COMMANDS.get(name)!)
    .filter((command) => !command.message)
    .flatMap((command) => [command.name, ...(command.aliases || [])]);
  assert.deepEqual([...SLACK_PIPELINE_COMMAND_NAMES], slackNames);
  for (const name of SLACK_PIPELINE_COMMAND_NAMES) assert.deepEqual(parseSlashCommand(`/${name}`), { cmd: name, arg: "" }, name);
  assert.equal(COMMANDS.get("CANCEL"), COMMANDS.get("stop"), "an alias is the same declaration");
  for (const name of ["fork", "update", "followups", "sudo", "next", "engine", "files", "home", "pending", "dashboard", "call", "settings", "secrets", "sendfile", "jobs"]) {
    assert.equal(COMMANDS.get(name), null, `/${name} is still executed outside the registry`);
  }
  for (const command of COMMANDS.commands) {
    assert.ok(command.summary, command.name);
    // Every command says how /help lists it wherever it is served, and nowhere else.
    assert.deepEqual(Object.keys(command.help || {}).sort(), [...command.intakes].sort(), command.name);
  }
});

test("parsing is pure: a name in any case, the trimmed rest, and only commands the intake serves", () => {
  assert.deepEqual(parseCommandText("  /Clear   now please \n"), { name: "clear", arg: "now please" });
  assert.deepEqual(parseCommandText("/stop"), { name: "stop", arg: "" });
  assert.deepEqual(parseCommandText("/status\nsecond line"), { name: "status", arg: "second line" });
  for (const text of ["", "stop", "please /stop", "/", null, undefined]) assert.equal(parseCommandText(text), null, String(text));
  assert.deepEqual(COMMANDS.parse("/CANCEL it", "platform-ingest"), { name: "cancel", arg: "it" });
  assert.equal(COMMANDS.parse("/cancel", "slack-pipeline"), null);
  assert.equal(COMMANDS.parse("/status", "slack-pipeline"), null);
  assert.deepEqual(COMMANDS.parse("/context", "slack-pipeline"), { name: "context", arg: "" });
  assert.equal(COMMANDS.parse("/contexts", "platform-ingest"), null);
  assert.deepEqual(COMMANDS.parse("/Model  claude   sonnet ", "platform-ingest"), { name: "model", arg: "claude   sonnet" });
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    // The three runtime commands are one grammar on every chat system; the scope word is the handler's to read.
    assert.deepEqual(COMMANDS.parse("/license any", intake), { name: "license", arg: "any" });
    assert.deepEqual(COMMANDS.parse("/effort high", intake), { name: "effort", arg: "high" });
    assert.deepEqual(COMMANDS.parse("/Model  Channel codex gpt-5.5 ", intake), { name: "model", arg: "Channel codex gpt-5.5" });
    // `/loop <interval> <task>` asks the harness for its own loop: the tail is bound by the one control list.
    for (const text of ["/loop", "/loop status", "/LOOP Stop", "/loop  stop  "]) assert.equal(COMMANDS.parse(text, intake)?.name, "loop", text);
    for (const text of ["/loop 5m check the deploy", "/loop stop now", "/loop stop the server every hour", "/looping"]) {
      assert.equal(COMMANDS.parse(text, intake), null, text);
    }
    assert.equal(COMMANDS.declines({ name: "loop", arg: "5m check" }, intake), true);
    assert.equal(COMMANDS.declines({ name: "loop", arg: "STOP" }, intake), false);
    assert.equal(COMMANDS.declines({ name: "fork", arg: "x" }, intake), false, "a name the registry does not serve is not its to decline");
  }
  // Slack hands the harness whatever follows /compact; the shared ingest treats a tail as a message.
  assert.deepEqual(COMMANDS.parse("/compact keep the plan", "slack-pipeline"), { name: "compact", arg: "keep the plan" });
  assert.equal(COMMANDS.parse("/compact keep the plan", "platform-ingest"), null);
  assert.deepEqual(COMMANDS.parse("/Compact ", "platform-ingest"), { name: "compact", arg: "" });
  assert.equal(COMMANDS.declines({ name: "license", arg: "any" }, "slack-pipeline"), false, "not served there at all");
});

test("a command's own rule and a handler's pass both leave the text to the caller", async () => {
  const seen: string[] = [];
  const registry = createCommandRegistry([
    defineCommand({ name: "echo", summary: "test", control: false, may: "participant", intakes: ["slack-pipeline", "platform-ingest"],
      accepts: { "platform-ingest": (arg) => arg !== "no" }, parse: (arg) => arg,
      run: async (_context, arg) => { seen.push(arg); return arg === "later" ? "pass" : undefined; } }),
    defineCommand({ name: "home", summary: "test", control: true, may: "participant", intakes: ["platform-ingest"], parse: () => null, run: async () => { seen.push("home"); } }),
  ]);
  const { emit } = collect();
  assert.equal(await registry.dispatch({ name: "echo", arg: "yes" }, context(), emit), true);
  assert.equal(await registry.dispatch({ name: "echo", arg: "later" }, context(), emit), false, "the handler ran and passed the text on");
  assert.equal(await registry.dispatch({ name: "echo", arg: "no" }, context(), emit), false);
  assert.equal(await registry.dispatch({ name: "echo", arg: "no" }, context({ intake: "slack-pipeline" }), emit), true, "the rule is per intake");
  assert.equal(registry.parse("/echo no", "platform-ingest"), null);
  assert.equal(registry.declines({ name: "echo", arg: "no" }, "platform-ingest"), true);
  // A control whose entry in the one list takes no tail (`/home sweet home` is a sentence).
  assert.equal(await registry.dispatch({ name: "home", arg: "sweet home" }, context(), emit), false);
  assert.equal(await registry.dispatch({ name: "home", arg: "" }, context(), emit), true);
  assert.deepEqual(seen, ["yes", "later", "no", "home"]);
  assert.deepEqual(registry.help("slack-pipeline"), [{ name: "echo", summary: "test", line: null }]);
});

test("dispatch runs the handler only where the command is served, and checks who may run it", async () => {
  const seen: unknown[] = [];
  const registry = createCommandRegistry([
    defineCommand({ name: "jobs", summary: "test", control: true, may: "admin", intakes: ["platform-ingest"],
      parse: (arg) => arg.split(/\s+/).filter(Boolean), run: async (_context, args) => { seen.push(args); } }),
    defineCommand({ name: "shout", summary: "test", control: false, may: "participant", intakes: ["slack-pipeline"], parse: (arg) => arg.toUpperCase(), run: async (_context, args) => { seen.push(args); } }),
  ]);
  const { replies, emit } = collect();
  assert.equal(await registry.dispatch({ name: "jobs", arg: "a  b" }, context(), emit), true);
  assert.deepEqual(replies, [{ kind: "not-allowed", command: "jobs", needs: "admin" }]);
  assert.deepEqual(seen, [], "a refused command never reaches its handler");
  assert.equal(await registry.dispatch({ name: "JOBS", arg: "a  b" }, context({ isAdmin: true }), emit), true);
  assert.deepEqual(seen, [["a", "b"]]);
  assert.equal(await registry.dispatch({ name: "jobs", arg: "" }, context({ intake: "slack-pipeline", isAdmin: true }), emit), false, "not served on that intake");
  assert.equal(await registry.dispatch({ name: "shout", arg: "hi" }, context(), emit), false);
  assert.equal(await registry.dispatch({ name: "shout", arg: "hi" }, context({ intake: "slack-pipeline" }), emit), true);
  assert.equal(await registry.dispatch({ name: "unknown", arg: "" }, context(), emit), false);
  assert.deepEqual(seen, [["a", "b"], "HI"]);
  assert.equal(sessionCommandReplyText(replies[0]), "Only organization admins can use `/jobs`.");
  assert.equal(slackCommandReplyText(replies[0]), "Only admins can use `/jobs`.");
});

test("a registry refuses a duplicate name, a malformed name, and a control no transport would route", () => {
  const command = (name: string, extra = {}) => defineCommand({ name, summary: "test", control: false, may: "participant", intakes: ["platform-ingest"], parse: () => null, run: async () => {}, ...extra });
  assert.throws(() => createCommandRegistry([command("one"), command("two", { aliases: ["one"] })]), /declared twice/);
  assert.throws(() => createCommandRegistry([command("/slash")]), /Invalid command name/);
  assert.throws(() => createCommandRegistry([command("Upper")]), /Invalid command name/);
  assert.throws(() => createCommandRegistry([command("brandnew", { control: true })]), /missing from CONTROL_COMMANDS/);
  assert.throws(() => createCommandRegistry([command("stop", { control: true, aliases: ["halt"] })]), /\/halt is missing from CONTROL_COMMANDS/);
  // Every control the registry declares is in the one list the transports route from.
  for (const declared of COMMANDS.commands.filter((item) => item.control)) {
    for (const name of [declared.name, ...(declared.aliases || [])]) assert.ok(CONTROL_COMMAND_NAMES.includes(name), name);
  }
});

function lane(over: Partial<SessionLane> = {}) {
  const calls: string[] = [];
  const base: SessionLane = {
    workCount: async () => { calls.push("workCount"); return 0; },
    isClearing: () => { calls.push("isClearing"); return false; },
    beginClear: () => { calls.push("beginClear"); return true; },
    endClear: () => { calls.push("endClear"); },
    cancelWaiting: async () => { calls.push("cancelWaiting"); return false; },
    stopLoops: () => { calls.push("stopLoops"); return 0; },
    abort: () => { calls.push("abort"); return { work: false, questions: false }; },
    reset: async () => { calls.push("reset"); },
    work: () => { calls.push("work"); return { active: [], clearing: false }; },
    waiting: async () => { calls.push("waiting"); return { count: 0, authors: [] }; },
    stopLoopTicks: () => { calls.push("stopLoopTicks"); return 0; },
  };
  return { calls, lane: { ...base, ...over } };
}

test("/stop and /clear run one sequence over the session's lane", async () => {
  for (const name of ["stop", "cancel"]) {
    const { calls, lane: session } = lane({ cancelWaiting: async () => { calls.push("cancelWaiting"); return true; }, stopLoops: () => { calls.push("stopLoops"); return 2; } });
    const { replies, emit } = collect();
    assert.equal(await COMMANDS.dispatch({ name, arg: "" }, context({ lane: session }), emit), true);
    assert.deepEqual(calls, ["isClearing", "cancelWaiting", "stopLoops", "abort"], "a stop never takes or releases the clear");
    assert.deepEqual(replies, [{ kind: "stopped", work: true, loops: 2, questionsCancelled: false }], "a discarded waiting request counts as stopped work");
  }
  {
    // A stop whose lane cancelled question forms says so; a waiting form alone is not "work".
    const { calls, lane: session } = lane({ abort: () => { calls.push("abort"); return { work: false, questions: true }; } });
    const { replies, emit } = collect();
    await COMMANDS.dispatch({ name: "stop", arg: "" }, context({ lane: session }), emit);
    assert.deepEqual(calls.filter((call) => call === "abort"), ["abort"], "the lane is asked to stop, and so to cancel its forms, exactly once");
    assert.deepEqual(replies, [{ kind: "stopped", work: false, loops: 0, questionsCancelled: true }]);
  }
  {
    const { calls, lane: session } = lane({ abort: () => { calls.push("abort"); return { work: true, questions: true }; }, stopLoops: () => { calls.push("stopLoops"); return 1; } });
    const { replies, emit } = collect();
    await COMMANDS.dispatch({ name: "clear", arg: "" }, context({ lane: session, intake: "slack-pipeline" }), async (reply) => { calls.push(`emit:${reply.kind}`); await emit(reply); });
    assert.deepEqual(calls, ["isClearing", "cancelWaiting", "beginClear", "stopLoops", "abort", "emit:clearing", "reset", "emit:cleared", "endClear"]);
    assert.deepEqual(replies.at(-1), { kind: "cleared", stoppedWork: true, loops: 1, questionsCancelled: true });
  }
  // A clear already under way answers at once, for /clear and /stop alike, and changes nothing.
  for (const name of ["clear", "stop"]) {
    const { calls, lane: session } = lane({ isClearing: () => true });
    const { replies, emit } = collect();
    await COMMANDS.dispatch({ name, arg: "" }, context({ lane: session }), emit);
    assert.deepEqual(replies, [{ kind: "clear-in-progress" }]);
    assert.deepEqual(calls, []);
  }
  {
    const { calls, lane: session } = lane({ beginClear: () => false });
    const { replies, emit } = collect();
    await COMMANDS.dispatch({ name: "clear", arg: "" }, context({ lane: session }), emit);
    assert.deepEqual(replies, [{ kind: "clear-in-progress" }]);
    assert.deepEqual(calls, ["isClearing", "cancelWaiting"], "a lost race for the clear neither stops work nor releases the winner's hold");
  }
  // The hold is released even when dropping the session fails.
  {
    const { calls, lane: session } = lane({ reset: async () => { throw new Error("database is locked"); } });
    await assert.rejects(COMMANDS.dispatch({ name: "clear", arg: "" }, context({ lane: session }), async () => {}), /database is locked/);
    assert.equal(calls.at(-1), "endClear");
  }
  await assert.rejects(COMMANDS.dispatch({ name: "stop", arg: "" }, context(), async () => {}), /needs the session's lane/);
});

// ── the derived control patterns ──────────────────────────────────────────────────────────────
// The patterns the transports and the quoted-control lookup used before they were derived,
// copied verbatim from the code they replaced, plus `/my` (a person's own settings, which takes
// arguments like /settings) added since.
// The hand-kept patterns, with the settings commands the registry gained since
// (/mode, /auto, /clean-mode, /network, /workdir, /folders, /drive, /agent-description, -examples and
// -hidden, and /vpn: src/gateway/settings/setting-commands.ts) added to both transports, and the
// personal `/automation [id]` (the typed ⏰ Automation button, gateway/chat-home.ts) added since.
// Since 0.7.3 `/resume`, `/menu` and `/delete` are controls on every chat system too, and so is
// `/btw <question>` (a side question: gateway/side-question.ts), which follows a quote to its session.
const OLD = {
  teams: (text: string) => /^\/(?:(?:goal(?:\s+(?:status|stop|clear))?|persistent(?:\s+(?:on|off|status))?|doctor(?:\s+(?:skills|context))?|memory|usage|mcp|skills)\s*$|rewind(?:\s|$)|(help|status|clear|stop|cancel|model|license|effort|harnesses|resume|menu|delete|btw|mode|auto|clean-mode|lean|network|workdir|folders|drive|agent-description|agent-examples|agent-hidden|vpn|settings|files|secrets|sendfile|jobs|automation)(?:\s|$))/i.test(text)
    || /^\/(?:(?:tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i.test(text) || /^\/(?:home|pending|dashboard|call)\s*$/i.test(text) || /^\/my(?:\s|$)/i.test(text),
  googleChat: /^\/(?:(?:goal(?:\s+(?:status|stop|clear))?|persistent(?:\s+(?:on|off|status))?|doctor(?:\s+(?:skills|context))?|memory|usage|mcp|skills)\s*$|rewind(?:\s|$)|(?:(help|status|clear|stop|cancel|model|license|effort|harnesses|resume|menu|delete|btw|mode|auto|clean-mode|lean|network|workdir|folders|drive|agent-description|agent-examples|agent-hidden|vpn|settings|files|secrets|sendfile|jobs|fork|tasks|context|my|automation)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$|(?:home|pending|dashboard|call)\s*$))/i,
  googleChatQueued: /^\/fork(?:\s|$)/i,
  quotedSession: /^\/(?:(?:goal(?:\s+(?:status|stop|clear))?|persistent(?:\s+(?:on|off|status))?|doctor(?:\s+(?:skills|context))?|memory|usage|mcp|skills)\s*$|rewind(?:\s|$)|(?:(stop|cancel|status|clear|tasks|context|resume|menu|delete|btw)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$))/i,
  sessionControls: /^\/(?:(?:tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i,
  conversationControls: /^\/(help|model|license|effort|harnesses)(?:\s+(.*))?$/is,
  compact: /^\/compact\s*$/i,
  home: /^\/home\s*$/i,
  pending: /^\/pending\s*$/i,
  personal: /^\/(?:(?:home|pending|dashboard|call)\s*$|(?:my|automation)(?:\s|$))/i,
};

// Every name any pattern knows, plus near misses, each with every shape of tail.
const NAMES = [...CONTROL_COMMAND_NAMES, "fork", "compact", "menu", "resume", "mode", "sudo", "delete", "update", "next", "clean", "engine", "followups",
  "helps", "stopp", "stopall", "statuses", "contexts", "looping", "loops", "homes", "pendings", "forks", "hel", "sto", "", "x"];
const TAILS = ["", " ", "  ", "\t", "\n", " now", "  two words", "\nnext line", " status", " stop", " STOP", "  stop  ", " stop now", " status\n", " statusx", " 5m check the deploy",
  " stop the server every hour", "s", "-x", ":x", ".", "/", " /stop", " sweet home", " default", " sonnet", " ", " stop"];
const CORPUS: string[] = [];
for (const name of NAMES) for (const tail of TAILS) for (const variant of [name, name.toUpperCase(), name.charAt(0).toUpperCase() + name.slice(1)]) {
  for (const lead of ["/", " /", "//", "", "\\/", "@bot /"]) CORPUS.push(`${lead}${variant}${tail}`);
}

test("the derived control patterns match exactly what the hand-kept ones matched", () => {
  assert.ok(CORPUS.length > 10_000);
  const matched = { control: 0, googleChat: 0, queued: 0, quoted: 0 };
  for (const text of CORPUS) {
    const label = JSON.stringify(text);
    // Microsoft Teams: what bypasses the work queue.
    assert.equal(CONTROL_COMMAND.test(text), OLD.teams(text), `Teams control ${label}`);
    // Google Chat: what a registered command answers directly, and what bypasses the work queue.
    assert.equal(GOOGLE_CHAT_CONTROL_COMMAND.test(text), OLD.googleChat.test(text), `Google Chat direct ${label}`);
    assert.equal(GOOGLE_CHAT_QUEUED_COMMAND.test(text), OLD.googleChatQueued.test(text), `Google Chat queued ${label}`);
    const googleControl = (direct: RegExp, queued: RegExp) => direct.test(text) && !queued.test(text);
    assert.equal(googleControl(GOOGLE_CHAT_CONTROL_COMMAND, GOOGLE_CHAT_QUEUED_COMMAND), googleControl(OLD.googleChat, OLD.googleChatQueued), `Google Chat control ${label}`);
    // The two transports route the same set past the queue.
    assert.equal(googleControl(GOOGLE_CHAT_CONTROL_COMMAND, GOOGLE_CHAT_QUEUED_COMMAND), CONTROL_COMMAND.test(text), `one control set ${label}`);
    // A quoted control that follows its quote to the session it is about.
    assert.equal(SESSION_SCOPED_CONTROL_COMMAND.test(text), OLD.quotedSession.test(text), `quoted session control ${label}`);
    // The personal commands.
    assert.equal(HOME_COMMAND.test(text), OLD.home.test(text), `home ${label}`);
    assert.equal(PENDING_COMMAND.test(text), OLD.pending.test(text), `pending ${label}`);
    assert.equal(PERSONAL_COMMAND.test(text), OLD.personal.test(text), `personal ${label}`);
    // session-controls.ts answered /tasks, /context and /loop; all three are the registry's now,
    // which reads the trimmed text as its callers hand it over.
    assert.equal(["tasks", "context", "loop"].includes(COMMANDS.parse(text, "platform-ingest")?.name || ""), OLD.sessionControls.test(text.trim()), `session controls ${label}`);
    // conversation-controls.js recognized these five by its own pattern, and /compact only bare.
    assert.equal(["help", "model", "license", "effort", "harnesses"].includes(COMMANDS.parse(text, "platform-ingest")?.name || ""), OLD.conversationControls.test(text.trim()), `conversation controls ${label}`);
    assert.equal(COMMANDS.parse(text, "platform-ingest")?.name === "compact", OLD.compact.test(text.trim()), `compact ${label}`);
    // Every control the registry answers on the shared ingest is one a transport routes past the queue.
    const answered = COMMANDS.parse(text, "platform-ingest");
    if (answered && COMMANDS.get(answered.name)?.control) assert.ok(CONTROL_COMMAND.test(text.trim()), `routed ${label}`);
    matched.control += Number(CONTROL_COMMAND.test(text));
    matched.googleChat += Number(GOOGLE_CHAT_CONTROL_COMMAND.test(text));
    matched.queued += Number(GOOGLE_CHAT_QUEUED_COMMAND.test(text));
    matched.quoted += Number(SESSION_SCOPED_CONTROL_COMMAND.test(text));
  }
  // The corpus exercises both answers of every pattern.
  for (const [name, count] of Object.entries(matched)) assert.ok(count > 50 && count < CORPUS.length - 50, `${name}: ${count}`);
  assert.equal(matched.googleChat - matched.queued, matched.control);
});

test("the control list is the only source of the patterns", () => {
  assert.deepEqual(CONTROL_COMMAND_NAMES, ["help", "status", "clear", "stop", "cancel", "model", "license", "effort", "harnesses", "resume", "menu", "delete", "mode", "auto", "clean-mode", "lean", "network", "workdir", "folders", "drive", "agent-description", "agent-examples", "agent-hidden", "vpn", "settings", "files", "secrets", "sendfile", "jobs", "tasks", "context", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind", "home", "pending", "dashboard", "call", "automation", "my"]);
  assert.equal(new Set(CONTROL_COMMAND_NAMES).size, CONTROL_COMMAND_NAMES.length);
  assert.equal(CONTROL_COMMAND.source, commandPattern(CONTROL_COMMANDS).source);
  assert.deepEqual(CONTROL_COMMANDS.filter((command) => command.session).map((command) => command.name), ["status", "clear", "stop", "cancel", "resume", "menu", "delete", "tasks", "context", "loop", "btw", "goal", "persistent", "doctor", "memory", "usage", "mcp", "skills", "rewind"]);
  assert.throws(() => controlCommandPattern(["stop", "nope"]), /Unknown control command: nope/);
  assert.ok(controlCommandPattern(["loop"]).test("/loop stop"));
  assert.equal(controlCommandPattern(["loop"]).test("/loop 5m check"), false);
});
