// The typed commands that were Slack's own and are now the registry's on every chat system
// (src/gateway/commands.ts): `/resume [command or session id]`. Slack's answers are pinned by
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
const { setThreadClean } = await import("../src/gateway/thread-engine.js");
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
function chat(platform: string, label: string) {
  const name = `XPLAT${label}${platform.toUpperCase()}`;
  const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
  const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
  const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
  const said: Row[] = [];
  const runs: Row[] = [];
  const connector: Row = { platform, deliveryIdentity: `test:${name}`, replyMenu: true,
    async post(message: Row) { said.push(message); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
    async edit(message: Row) { said.push(message); } };
  const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null,
    run: async (args: Row) => { runs.push(args); return { content: "an answer", engine: "claude" }; } });
  let count = 0;
  const send = (text: string, { user = MEMBER, attachments = [] as Row[] } = {}) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel",
    conversationName: name, userId: user, userName: user === ADMIN ? "Admin" : "Member", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`,
    text, attachments, mentions: [] });
  const slug = async () => String((await getChannelEntry(conversationId))?.slug || "");
  return { conversationId, threadKey, said, runs, send, slug, last: () => String(said.at(-1)?.text || "") };
}

/** A lane with nothing in it, or with someone's request running. */
const lane = (busy = false) => ({
  work: () => ({ active: busy ? [{ author: "U_SOMEONE", kind: "turn" }] : [], clearing: false }),
  waiting: async () => ({ count: 0, authors: [] as string[] }),
}) as unknown as SessionLane;
/** One typed command through the registry, as `intake` hands it over. */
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
