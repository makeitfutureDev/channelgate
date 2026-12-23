// The typed commands that were Slack's own and are now the registry's on every chat system
// (src/gateway/commands.ts): `/resume [command or session id]`, `/menu` and `/clean [off|message]`. Slack's answers are pinned by
// test/slack-in-thread-commands.test.ts and test/slack-runtime-selection.test.ts; here the same
// declarations are reached through the intake Microsoft Teams and Google Chat share
// (platforms/ingest.js → conversation-controls.js), with the same decisions, and through the
// registry from both intakes alike.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureTestEnv } from "./helpers.js";
import type { CommandContext, CommandIntake, CommandReply, SessionLane } from "../src/gateway/commands.ts";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
type Row = Record<string, any>;
const { useFakeRuntime } = await import("./runtime-fake.js");
await useFakeRuntime();
const { setUser, getChannelEntry, getChannelMeta, upsertChannelEntry, saveChannelMeta, defaultChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { COMMANDS } = await import("../src/gateway/commands.ts");
const { CONTROL_COMMAND, SESSION_SCOPED_CONTROL_COMMAND } = await import("../src/gateway/command-names.ts");
const { setThreadClean, getThreadClean } = await import("../src/gateway/thread-engine.js");
const { saveSession, getSession } = await import("../src/gateway/sessions.js");
const { resumeReplyForThread } = await import("../src/gateway/resume-session.ts");
const { sessionCommandReplyText } = await import("../src/platforms/command-replies.ts");
const { slackCommandReplyText } = await import("../src/slack/command-replies.ts");
const createIngest = (await import("../src/platforms/ingest.js")).createIngest as unknown as (options: Row) => (message: Row) => Promise<Row>;

saveSettings({ engine: "claude", enginePool: "", engineEnabled: { claude: true, codex: true }, memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
const MEMBER = "U_XPLAT_MEMBER", ADMIN = "U_XPLAT_ADMIN";
await setUser(MEMBER, { name: "Member", approved: true });
await setUser(ADMIN, { name: "Admin", approved: true, isAdmin: true });
const quiet = { error() {}, warn() {}, info() {}, log() {} };
const PLATFORMS = ["msteams", "googlechat"] as const;

/** One conversation of `platform` behind the real shared intake, with a recording connector. */
function chat(platform: string, label: string, { isDM = false } = {}) {
  const name = `XPLAT${label}${platform.toUpperCase()}`;
  const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
  const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
  const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
  const said: Row[] = [];
  const runs: Row[] = [];
  const historyReads: Row[] = [];
  const connector: Row = { platform, deliveryIdentity: `test:${name}`, replyMenu: true,
    // The thread's earlier messages, as a connector that can read them offers them.
    hydrationScope: () => ({ threadKey }),
    async readHistory(scope: Row) { historyReads.push(scope); return []; },
    async post(message: Row) { said.push(message); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
    async edit(message: Row) { said.push(message); } };
  const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
    run: async (args: Row) => { runs.push(args); return { content: "an answer", engine: "claude" }; } });
  let count = 0;
  const send = (text: string, { user = MEMBER, attachments = [] as Row[] } = {}) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM, kind: isDM ? "dm" : "channel",
    conversationName: name, userId: user, userName: user === ADMIN ? "Admin" : "Member", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`,
    text, attachments, mentions: [] });
  const slug = async () => String((await getChannelEntry(conversationId))?.slug || "");
  return { conversationId, threadKey, said, runs, historyReads, send, slug, last: () => String(said.at(-1)?.text || "") };
}

/** A lane with nothing in it, or with someone's request running. */
const lane = (busy = false) => ({
  work: () => ({ active: busy ? [{ author: "U_SOMEONE", kind: "turn" }] : [], clearing: false }),
  waiting: async () => ({ count: 0, authors: [] as string[] }),
  isClearing: () => false, beginClear: () => true, endClear() {},
}) as unknown as SessionLane;
/** One typed command through the registry, as `intake` hands it over. */
async function viaMessage(intake: CommandIntake, at: { channelId: string; slug: string; sessionKey: string }, text: string, { withAttachments = false, isAdmin = false } = {}) {
  const invocation = COMMANDS.readMessage(text, intake);
  assert.ok(invocation, `${text} starts a message-stage command on ${intake}`);
  const replies: CommandReply[] = [];
  const context: CommandContext = { intake, channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey, actor: isAdmin ? ADMIN : MEMBER, isAdmin,
    meta: (await getChannelMeta(at.slug)) as Row, withAttachments };
  const answered = await COMMANDS.dispatchMessage(invocation, context, async (reply) => { replies.push(reply); });
  return { answered, replies, rest: invocation.arg };
}
async function viaRegistry(intake: CommandIntake, at: { channelId: string; slug: string; sessionKey: string }, text: string, { busy = false, isAdmin = false } = {}) {
  const invocation = COMMANDS.parse(text, intake);
  assert.ok(invocation, `${text} is a command on ${intake}`);
  const replies: CommandReply[] = [];
  const context: CommandContext = { intake, channelId: at.channelId, slug: at.slug, sessionKey: at.sessionKey, actor: isAdmin ? ADMIN : MEMBER, isAdmin,
    meta: (await getChannelMeta(at.slug)) as Row, lane: lane(busy) };
  const answered = await COMMANDS.dispatch(invocation, context, async (reply) => { replies.push(reply); });
  return { answered, replies };
}
async function registryConversation(label: string) {
  const channelId = `C_XPLAT_${label}`;
  const info = { name: `xplat-${label.toLowerCase()}`, type: "channel", isDM: false };
  const entry = await upsertChannelEntry(channelId, info);
  await saveChannelMeta(entry.slug, { ...defaultChannelMeta({ channelId, ...info, platform: undefined }), access: "approved", template: "custom" });
  return { channelId, slug: entry.slug as string, sessionKey: "1900000000.000100" };
}

// ── /resume ──────────────────────────────────────────────────────────────────────────────────

test("/resume is one declaration served on both intakes, answered at once and following a quoted session", () => {
  const command = COMMANDS.get("resume");
  assert.ok(command);
  assert.deepEqual([command!.control, command!.may, command!.intakes], [true, "participant", ["slack-pipeline", "platform-ingest"]]);
  for (const text of ["/resume", "/resume abc", "/RESUME cd \"/x\" && claude --resume abcdef12"]) {
    assert.ok(CONTROL_COMMAND.test(text), text);
    assert.ok(SESSION_SCOPED_CONTROL_COMMAND.test(text), text);
    for (const intake of ["slack-pipeline", "platform-ingest"] as const) assert.equal(COMMANDS.parse(text, intake)?.name, "resume");
  }
});

test("/resume decides the same on both intakes: bare, unreadable, working, clean", async () => {
  const at = await registryConversation("RESUMEDECIDE");
  const bare = await resumeReplyForThread({ entry: { slug: at.slug }, meta: await getChannelMeta(at.slug) as Row }, at.sessionKey);
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    assert.deepEqual((await viaRegistry(intake, at, "/resume")).replies, [{ kind: "said", text: bare }]);
    const unreadable = (await viaRegistry(intake, at, "/resume not a session")).replies;
    assert.equal(unreadable.length, 1);
    assert.match((unreadable[0] as { text: string }).text, /^I couldn't find a session id in that\./);
    assert.deepEqual((await viaRegistry(intake, at, "/resume abcdef12-aaaa-4bbb-8ccc-123456789abc", { busy: true })).replies, [{ kind: "resume-working" }]);
    await setThreadClean(at.slug, at.sessionKey, true);
    assert.deepEqual((await viaRegistry(intake, at, "/resume abcdef12-aaaa-4bbb-8ccc-123456789abc")).replies, [{ kind: "resume-clean-session" }]);
    // A bare /resume still answers in a clean session.
    assert.equal((await viaRegistry(intake, at, "/resume")).replies[0].kind, "said");
    await setThreadClean(at.slug, at.sessionKey, false);
  }
  // Each chat system words the two refusals in its own terms; Slack's wording is unchanged.
  assert.equal(slackCommandReplyText({ kind: "resume-working" }), "This thread is mid-run — `stop` it first, then `/resume`.");
  assert.equal(slackCommandReplyText({ kind: "resume-clean-session" }), "This thread is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here.");
  assert.equal(sessionCommandReplyText({ kind: "resume-working" }), "This session is working — stop it first with `/stop`, then `/resume`.");
  assert.match(String(sessionCommandReplyText({ kind: "resume-clean-session" })), /^This session is running `\/clean`/);
});

for (const platform of PLATFORMS) {
  test(`${platform}: a typed /resume is the registry's command, not a request for the agent`, async () => {
    const c = chat(platform, "RESUME");
    await c.send("/resume");
    assert.match(c.last(), /^No session in this thread yet — send a message first\. To continue an existing session here, use `\/resume <command or session id>`\.$/);
    await c.send("/resume not a session");
    assert.match(c.last(), /^I couldn't find a session id in that\./);
    await setThreadClean(await c.slug(), c.threadKey, true);
    await c.send("/resume abcdef12-aaaa-4bbb-8ccc-123456789abc");
    assert.equal(c.last(), "This session is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here.");
    assert.equal(c.runs.length, 0, "no engine turn");
  });
}

test("Teams and Google Chat adopt a Claude Code or Codex session through the same core, and the next turn resumes it", () => {
  execFileSync(process.execPath, ["--experimental-test-module-mocks", fileURLToPath(new URL("./fixtures/chat-resume-handler.mjs", import.meta.url))], {
    env: process.env, stdio: "pipe", encoding: "utf8", timeout: 60_000,
  });
});

// Also: `/resume` is answered at once on Teams and Google Chat, past the session's queue, so the
// lane is read again right before each write and a request that started meanwhile keeps its session.
test("Teams and Google Chat: a member's /resume <id> searches only the conversation's container and is refused in words; a request that starts meanwhile is never overwritten", () => {
  execFileSync(process.execPath, ["--experimental-test-module-mocks", fileURLToPath(new URL("./fixtures/chat-resume-member.mjs", import.meta.url))], {
    env: process.env, stdio: "pipe", encoding: "utf8", timeout: 60_000,
  });
});

// ── /clean ───────────────────────────────────────────────────────────────────────────────────

test("/clean is read from the request on both intakes, never by name at the command stage, and is no control", () => {
  const command = COMMANDS.get("clean");
  assert.ok(command?.message);
  assert.deepEqual([command!.control, command!.may, command!.intakes], [false, "admin", ["slack-pipeline", "platform-ingest"]]);
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    for (const [text, rest] of [["/clean", ""], ["/CLEAN off", "off"], ["/clean: summarize this", "summarize this"], ["/clean — two\nlines", "two\nlines"], ["  /clean   x  ", "x"]]) {
      assert.deepEqual(COMMANDS.readMessage(text, intake), { name: "clean", arg: rest }, text);
      assert.equal(COMMANDS.parse(text, intake), null, `${text} is no command-stage command`);
    }
    for (const text of ["/cleanup", "clean", "please /clean", "/cleaner off"]) assert.equal(COMMANDS.readMessage(text, intake), null, text);
  }
  for (const text of ["/clean", "/clean off"]) assert.equal(CONTROL_COMMAND.test(text), false, `${text} waits for the session like a request`);
});

test("an admin's /clean decides the same on both intakes: on, a request, files, off, and a session rotated only across the boundary", async () => {
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    const at = await registryConversation(`CLEAN${intake === "slack-pipeline" ? "S" : "I"}`);
    await saveSession(at.slug, at.sessionKey, "11111111-aaaa-4bbb-8ccc-000000000001", "claude");
    assert.deepEqual(await viaMessage(intake, at, "/clean", { isAdmin: true }), { answered: true, replies: [{ kind: "clean-on" }], rest: "" });
    assert.equal(await getThreadClean(at.slug, at.sessionKey), true);
    assert.ok(!(await getSession(at.slug, at.sessionKey)), "entering clean rotates the session");
    // Already clean: the session it has now is a clean one and stays.
    await saveSession(at.slug, at.sessionKey, "11111111-aaaa-4bbb-8ccc-000000000002", "claude");
    assert.deepEqual(await viaMessage(intake, at, "/clean what is 2+2", { isAdmin: true }), { answered: false, replies: [], rest: "what is 2+2" });
    assert.equal(await getSession(at.slug, at.sessionKey), "11111111-aaaa-4bbb-8ccc-000000000002");
    // Files with nothing typed after it: the files are the request.
    assert.deepEqual(await viaMessage(intake, at, "/clean", { withAttachments: true, isAdmin: true }), { answered: false, replies: [], rest: "" });
    assert.deepEqual(await viaMessage(intake, at, "/clean off", { isAdmin: true }), { answered: true, replies: [{ kind: "clean-off" }], rest: "off" });
    assert.equal(await getThreadClean(at.slug, at.sessionKey), false);
    assert.ok(!(await getSession(at.slug, at.sessionKey)), "leaving clean rotates the session");
  }
  assert.equal(slackCommandReplyText({ kind: "clean-on" }), "🧼 This thread is now *clean* — a fresh session with no MCP servers, skills, or gateway context; just the base model + your message. Send the message (or `/clean off` to revert).");
  assert.equal(slackCommandReplyText({ kind: "clean-off" }), "✅ Clean mode is *off* for this thread — the next message starts a fresh session with the channel's normal tools again.");
});

// Clean mode is an organization admin's switch, in every form, on both intakes: a non-admin's
// `/clean`, `/clean off` and `/clean <message>` are each refused with the registry's one
// not-allowed reply, the session's flag and its session stay as they were, and `answered` is true,
// so neither intake runs the rest of the message.
test("a non-admin's /clean, /clean off and /clean <message> are refused on both intakes and change nothing", async () => {
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    const at = await registryConversation(`CLEANDENY${intake === "slack-pipeline" ? "S" : "I"}`);
    const sessionId = "11111111-aaaa-4bbb-8ccc-0000000000d1";
    await saveSession(at.slug, at.sessionKey, sessionId, "claude");
    for (const flag of [false, true]) {
      await setThreadClean(at.slug, at.sessionKey, flag);
      for (const [text, rest] of [["/clean", ""], ["/clean off", "off"], ["/clean hello", "hello"]]) {
        for (const withAttachments of [false, true]) {
          assert.deepEqual(await viaMessage(intake, at, text, { withAttachments }),
            { answered: true, replies: [{ kind: "not-allowed", command: "clean", needs: "admin" }], rest }, `${intake} ${text} (clean ${flag})`);
          assert.equal(await getThreadClean(at.slug, at.sessionKey), flag, `${text} leaves the flag`);
          assert.equal(await getSession(at.slug, at.sessionKey), sessionId, `${text} leaves the session`);
        }
      }
    }
  }
  assert.equal(slackCommandReplyText({ kind: "not-allowed", command: "clean", needs: "admin" }), "Only admins can use `/clean`.");
  assert.equal(sessionCommandReplyText({ kind: "not-allowed", command: "clean", needs: "admin" }), "Only organization admins can use `/clean`.");
});

for (const platform of PLATFORMS) {
  test(`${platform}: /clean runs the session bare and /clean off restores it, through the shared intake`, async () => {
    const c = chat(platform, "CLEAN");
    await c.send("/clean", { user: ADMIN });
    assert.equal(c.last(), "🧼 This session is now **clean** — a fresh session with no connections, skills or gateway context; just the base model and your message. Send the message (or `/clean off` to revert).");
    assert.equal(c.runs.length, 0);
    assert.equal(await getThreadClean(await c.slug(), c.threadKey), true);
    await c.send("/clean summarize the release notes", { user: ADMIN });
    assert.equal(c.runs.length, 1);
    assert.equal(c.runs[0].text, "summarize the release notes", "only the request reaches the harness");
    assert.equal(c.runs[0].getFallbackContext, null, "a clean session is never handed the thread's earlier messages");
    assert.equal(c.historyReads.length, 0, "nor are they read for it");
    await c.send("/clean off", { user: ADMIN });
    assert.equal(c.last(), "✅ Clean mode is **off** for this session — the next message starts a fresh session with the conversation’s normal tools again.");
    assert.equal(await getThreadClean(await c.slug(), c.threadKey), false);
    await c.send("hello again");
    assert.equal(c.runs.length, 2);
    assert.equal(c.runs[1].text.endsWith("hello again"), true);
    assert.equal(typeof c.runs[1].getFallbackContext, "function", "the conversation's normal turn may replay the thread again");
  });

  test(`${platform}: a harness directive before /clean is read first, as on Slack`, async () => {
    const c = chat(platform, "CLEANDIRECTIVE");
    await c.send("codex /clean list the files", { user: ADMIN });
    assert.equal(c.runs.length, 1);
    assert.equal(c.runs[0].text, "list the files");
    assert.equal(await getThreadClean(await c.slug(), c.threadKey), true);
  });

  for (const isDM of [false, true]) {
    test(`${platform}: a non-admin's /clean, /clean off and /clean <message> are refused once and run nothing${isDM ? ", in a direct message too" : ""}`, async () => {
      const c = chat(platform, isDM ? "CLEANDENYDM" : "CLEANDENY", { isDM });
      for (const text of ["/clean", "/clean off", "/clean summarize the release notes", "codex /clean list the files"]) {
        const before = c.said.length;
        await c.send(text);
        assert.equal(c.said.length, before + 1, `${text}: one reply`);
        assert.equal(c.last(), "Only organization admins can use `/clean`.", text);
        assert.equal(c.runs.length, 0, `${text}: no turn runs, clean or not`);
        assert.equal(await getThreadClean(await c.slug(), c.threadKey), false, `${text}: the session is not made clean`);
      }
    });
  }

  test(`${platform}: a session an admin made clean stays clean for a non-admin, who cannot switch it off`, async () => {
    const c = chat(platform, "CLEANSTICKY");
    await c.send("/clean", { user: ADMIN });
    assert.equal(await getThreadClean(await c.slug(), c.threadKey), true);
    await c.send("what does this function do");
    assert.equal(c.runs.length, 1, "the member's ordinary message runs");
    assert.equal(c.runs[0].getFallbackContext, null, "and runs clean: no thread replay");
    await c.send("/clean off");
    assert.equal(c.last(), "Only organization admins can use `/clean`.");
    assert.equal(c.runs.length, 1);
    assert.equal(await getThreadClean(await c.slug(), c.threadKey), true, "the session stays clean");
    await c.send("and this one");
    assert.equal(c.runs.length, 2);
    assert.equal(c.runs[1].getFallbackContext, null, "still clean");
  });
}

// ── /menu ────────────────────────────────────────────────────────────────────────────────────

test("/menu is one declaration on both intakes: a session control whose answer each chat system draws", async () => {
  const command = COMMANDS.get("menu");
  assert.deepEqual([command!.control, command!.may, command!.intakes], [true, "participant", ["slack-pipeline", "platform-ingest"]]);
  const at = await registryConversation("MENU");
  for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
    // What follows the name is ignored, as Slack always did.
    for (const text of ["/menu", "/MENU please"]) {
      assert.ok(CONTROL_COMMAND.test(text) && SESSION_SCOPED_CONTROL_COMMAND.test(text), text);
      assert.deepEqual((await viaRegistry(intake, at, text)).replies, [{ kind: "menu" }]);
    }
  }
  assert.equal(slackCommandReplyText({ kind: "menu" }), null, "Slack posts its own menu card");
  // Teams and Google Chat post the menu under a sentence built from the menu itself; without a
  // menu the text says what to type instead.
  assert.match(String(sessionCommandReplyText({ kind: "menu" })), /cannot show the reply menu/);
});

test("the /menu sentence names exactly the buttons the menu carries: Call only while voice calls are available", async () => {
  const { replyMenuSentence, replyMenuKinds } = await import("../src/gateway/reply-menu.ts");
  assert.equal(replyMenuSentence({ dashboard: true, call: false }), "Menu for this session: Files, Variables, Settings, Dashboard.");
  assert.equal(replyMenuSentence({ dashboard: true, call: true }), "Menu for this session: Files, Variables, Settings, Dashboard, Call.");
  assert.equal(replyMenuSentence(null), "Menu for this session: Files, Variables, Settings.");
  for (const menu of [{ dashboard: true, call: true }, { dashboard: true }, {}]) {
    assert.equal(replyMenuSentence(menu).split(": ")[1].split(", ").length, replyMenuKinds(menu).length);
  }
});

for (const platform of PLATFORMS) {
  test(`${platform}: /menu posts this session's reply menu, bound to the person who asked, and starts no turn`, async () => {
    const c = chat(platform, "MENU");
    await c.send("/menu");
    const posted = c.said.at(-1)!;
    // Voice calls are off on this gateway: the menu has no Call button, and the sentence says so.
    assert.equal(posted.menu.call, false);
    assert.equal(posted.text, "Menu for this session: Files, Variables, Settings, Dashboard.");
    assert.ok(posted.menu, "the reply menu rides the answer");
    assert.deepEqual([posted.menu.conversationId, posted.menu.sessionKey, posted.menu.authorId, posted.menu.dashboard], [c.conversationId.replace(/^(teams|gchat):/, ""), c.threadKey, MEMBER, true]);
    assert.deepEqual(posted.menu.files, []);
    assert.equal(c.runs.length, 0);
  });
}

// ── /update is no typed command ──────────────────────────────────────────────────────────────

test("/update is no typed command on any chat system: the registry, the control routing and Slack's reader all leave it as text", async () => {
  const { parseSlashCommand } = await import("../src/slack/message-normalize.js");
  assert.equal(COMMANDS.get("update"), null);
  for (const text of ["/update", "/update now", "/UPDATE"]) {
    for (const intake of ["slack-pipeline", "platform-ingest"] as const) {
      assert.equal(COMMANDS.parse(text, intake), null, text);
      assert.equal(COMMANDS.readMessage(text, intake), null, text);
    }
    assert.equal(CONTROL_COMMAND.test(text), false, text);
    assert.equal((parseSlashCommand as (text: string) => unknown)(text), null, text);
  }
  // The gateway update itself stays: the agent's tool for admins and the updater behind it.
  const { GATEWAY_TOOL_NAMES } = await import("../src/gateway/mcp-catalog.js") as unknown as { GATEWAY_TOOL_NAMES: readonly string[] };
  assert.ok(GATEWAY_TOOL_NAMES.includes("update_gateway"));
  const updater = await import("../src/gateway/updater.js");
  assert.equal(typeof updater.startUpdate, "function");
});

for (const platform of PLATFORMS) {
  test(`${platform}: a typed /update is an ordinary request for the agent`, async () => {
    const c = chat(platform, "UPDATE");
    await c.send("/update", { user: ADMIN });
    assert.equal(c.runs.length, 1);
    assert.match(c.runs[0].text, /\/update$/);
  });
}

// ── /followups removed (0.7.3): `/pending` and, on Slack, the bare word `pending` stay ─────────

test("/followups and the words followups, follow-ups, my followups, my follow-ups are no command on any intake; /pending and pending still are", async () => {
  const { isPendingCommand, parseSlashCommand } = await import("../src/slack/message-normalize.js") as unknown as {
    isPendingCommand: (text: string) => boolean; parseSlashCommand: (text: string) => { cmd: string } | null };
  for (const text of ["/followups", "/follow-ups", "followups", "follow-ups", "my followups", "my follow-ups"]) {
    assert.equal(isPendingCommand(text), false, text);
    assert.equal(parseSlashCommand(text), null, text);
    assert.equal(CONTROL_COMMAND.test(text), false, text);
    for (const intake of ["slack-pipeline", "platform-ingest"] as const) assert.equal(COMMANDS.parse(text, intake), null, `${intake}: ${text}`);
  }
  assert.equal(parseSlashCommand("/pending")?.cmd, "pending");
  for (const text of ["pending", "Pending.", "PENDING"]) assert.equal(isPendingCommand(text), true, text);
  for (const platform of PLATFORMS) {
    const c = chat(platform, "FOLLOWUPSGONE");
    await c.send("/followups");
    assert.equal(c.runs.length, 1, `${platform}: /followups is a request for the agent`);
    const before = c.runs.length;
    await c.send("/pending");
    assert.equal(c.runs.length, before, `${platform}: /pending is answered by the gateway`);
    assert.ok(c.said.length > 0);
  }
});

for (const platform of PLATFORMS) {
  test(`${platform}: controls answer directly and work modes carry only the admitted message`, async () => {
    const c = chat(platform, "WORK");
    for (const command of ["/goal status", "/persistent status", "/doctor", "/context all", "/memory", "/mcp", "/skills", "/rewind", "/btw why?"]) {
      await c.send(command);
      assert.ok(c.last(), command);
      assert.equal(c.runs.length, 0, command);
    }
    for (const command of ["/goal finish the tests", "/persistent verify the report", "/doctor fix", "/plan an audit", "/learn"]) {
      await c.send(command);
      assert.equal(c.runs.at(-1)?.chatInput, command);
    }
  });
}
