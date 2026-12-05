// The command registry (src/gateway/commands.ts) and the one control-command list
// (src/gateway/command-names.ts) every transport's routing pattern is derived from.
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

ensureTestEnv();
const { COMMANDS, createCommandRegistry, defineCommand, parseCommandText } = await import("../src/gateway/commands.ts");
const { CONTROL_COMMAND, CONTROL_COMMAND_NAMES, CONTROL_COMMANDS, SESSION_SCOPED_CONTROL_COMMAND, commandPattern, controlCommandPattern } = await import("../src/gateway/command-names.ts");
const { HOME_COMMAND, PENDING_COMMAND, PERSONAL_COMMAND } = await import("../src/gateway/personal-commands.ts");
const { SESSION_CONTROL_COMMAND } = await import("../src/platforms/session-controls.ts");
const { GOOGLE_CHAT_CONTROL_COMMAND, GOOGLE_CHAT_QUEUED_COMMAND } = await import("../src/platforms/googlechat/events.js");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { slackCommandReplyText } = await import("../src/slack/command-replies.ts");
type CommandContext = import("../src/gateway/commands.ts").CommandContext;
type CommandReply = import("../src/gateway/commands.ts").CommandReply;
type SessionLane = import("../src/gateway/commands.ts").SessionLane;

const context = (over: Partial<CommandContext> = {}): CommandContext => ({ intake: "platform-ingest", channelId: "teams:registry", slug: "registry", sessionKey: "s", actor: "u", isAdmin: false, meta: {}, ...over });
const collect = () => { const replies: CommandReply[] = []; return { replies, emit: async (reply: CommandReply) => { replies.push(reply); } }; };

test("the registry declares each migrated command once, with where it is served", () => {
  assert.deepEqual(COMMANDS.commands.map((command) => [command.name, command.aliases || [], command.control, command.may, command.intakes]), [
    ["clear", [], true, "participant", ["slack-pipeline", "platform-ingest"]],
    ["stop", ["cancel"], true, "participant", ["platform-ingest"]],
    ["context", [], true, "participant", ["slack-pipeline", "platform-ingest"]],
    ["status", [], true, "participant", ["platform-ingest"]],
  ]);
  assert.deepEqual(COMMANDS.served("platform-ingest"), ["clear", "stop", "context", "status"]);
  assert.deepEqual(COMMANDS.served("slack-pipeline"), ["clear", "context"]);
  assert.equal(COMMANDS.get("CANCEL"), COMMANDS.get("stop"), "an alias is the same declaration");
  assert.equal(COMMANDS.get("model"), null, "/model is not migrated");
  for (const command of COMMANDS.commands) assert.ok(command.summary, command.name);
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
  assert.equal(COMMANDS.parse("/model sonnet", "platform-ingest"), null);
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
// copied verbatim from the code they replaced.
const OLD = {
  teams: (text: string) => /^\/(help|status|clear|stop|cancel|model|license|effort|harnesses|settings|files|secrets|sendfile|jobs)(?:\s|$)/i.test(text)
    || /^\/(?:(?:tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i.test(text) || /^\/(?:home|pending|dashboard|call)\s*$/i.test(text),
  googleChat: /^\/(?:(help|status|clear|stop|cancel|model|license|effort|harnesses|settings|files|secrets|sendfile|jobs|fork|tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$|(?:home|pending|dashboard|call)\s*$)/i,
  googleChatQueued: /^\/fork(?:\s|$)/i,
  quotedSession: /^\/(?:(stop|cancel|status|clear|tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i,
  sessionControls: /^\/(?:(?:tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i,
  home: /^\/home\s*$/i,
  pending: /^\/pending\s*$/i,
  personal: /^\/(?:home|pending|dashboard|call)\s*$/i,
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
    // session-controls.ts answered /tasks, /context and /loop; /context is the registry's now.
    assert.equal(SESSION_CONTROL_COMMAND.test(text) || /^\/context(?:\s|$)/i.test(text), OLD.sessionControls.test(text), `session controls ${label}`);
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
  assert.deepEqual(CONTROL_COMMAND_NAMES, ["help", "status", "clear", "stop", "cancel", "model", "license", "effort", "harnesses", "settings", "files", "secrets", "sendfile", "jobs", "tasks", "context", "loop", "home", "pending", "dashboard", "call"]);
  assert.equal(new Set(CONTROL_COMMAND_NAMES).size, CONTROL_COMMAND_NAMES.length);
  assert.equal(CONTROL_COMMAND.source, commandPattern(CONTROL_COMMANDS).source);
  assert.deepEqual(CONTROL_COMMANDS.filter((command) => command.session).map((command) => command.name), ["status", "clear", "stop", "cancel", "tasks", "context", "loop"]);
  assert.throws(() => controlCommandPattern(["stop", "nope"]), /Unknown control command: nope/);
  assert.ok(controlCommandPattern(["loop"]).test("/loop stop"));
  assert.equal(controlCommandPattern(["loop"]).test("/loop 5m check"), false);
});
