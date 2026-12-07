// `/resume <session id>` typed by an approved MEMBER (not an organization admin) on Microsoft
// Teams and Google Chat, through the real intake: the core command resolves the runtime as the
// member's own (`isAdminAuthor: false`, the project lane), so only the conversation's container is
// searched and never the daemon's own engine history, and a session that lives only there is
// refused in words. An admin typing the same id in the same conversation finds it there. And
// because `/resume` is answered at once there, past the session's queue, the core reads the lane
// again right before each write: a request that starts while the id is looked up keeps its
// session. A subprocess enables Node's module mock for just the runtime resolver, as
// chat-resume-handler.mjs does (the real resolver would reach for a real container).
import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "../helpers.js";

ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
const actualResolver = await import("../../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("../runtime-fake.js");
const { saveSettings } = await import("../../src/config/settings.js");
const { setUser, getChannelEntry, patchChannelMeta } = await import("../../src/config/store.js");
const { getSession } = await import("../../src/gateway/sessions.js");
const { getThreadEngine } = await import("../../src/gateway/thread-engine.js");
const { engineStateDir } = await import("../../src/engines/registry.js");
const { effectiveWorkDir } = await import("../../src/gateway/folders.js");
const backend = createFakeRuntimeBackend();
const scopes = [];
const searched = [];
backend.inspectState = async (_target, { globs }) => { searched.push(globs); return []; };
mock.module("../../src/runtimes/resolve.js", {
  namedExports: { ...actualResolver, resolveRuntime: (slug, meta, options) => { scopes.push(options?.isAdminAuthor === true); return fakeTarget(backend, slug, meta, options); } },
});
const { createIngest } = await import("../../src/platforms/ingest.js");
const { COMMANDS } = await import("../../src/gateway/commands.ts");

const quiet = { error() {}, warn() {}, info() {}, log() {} };
saveSettings({ engine: "claude", engineFallback: false, memoryReviewEvery: 0, composioMode: "personal", engineEnabled: { claude: true, codex: true } });
const MEMBER = "U_CHAT_RESUME_MEMBER", ADMIN = "U_CHAT_RESUME_ADMIN";
await setUser(MEMBER, { name: "Resume Member", approved: true });
await setUser(ADMIN, { name: "Resume Admin", approved: true, isAdmin: true });
try {
  for (const platform of ["msteams", "googlechat"]) {
    const name = `CHATRESUMEMEMBER${platform.toUpperCase()}`;
    const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
    const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
    const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
    const said = [];
    const connector = { platform, deliveryIdentity: `test:${name}`,
      async post({ text }) { said.push(text); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
      async edit({ text }) { said.push(text); } };
    const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null });
    let count = 0;
    const send = (text, userId) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
      userId, userName: "Resume Person", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`, text, attachments: [], mentions: [] });

    await send("/resume", MEMBER);
    const entry = await getChannelEntry(conversationId);
    await patchChannelMeta(entry.slug, { access: "approved" });
    // A Claude Code session of THIS conversation's folder that exists only in the daemon's own history.
    const sessionId = `abcdef12-aaaa-4bbb-8ccc-1234567890${platform === "msteams" ? "a1" : "a2"}`;
    const workDir = effectiveWorkDir(entry.slug, { platform });
    mkdirSync(workDir, { recursive: true });
    const projectDir = path.join(engineStateDir("claude"), "projects", workDir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${JSON.stringify({ type: "user", sessionId, cwd: workDir, message: { role: "user", content: "host only" } })}\n`);

    scopes.length = 0; searched.length = 0;
    await send(`/resume ${sessionId}`, MEMBER);
    assert.deepEqual(scopes, [false], `${platform}: the member's own runtime, never an admin's`);
    assert.ok(searched.length > 0, `${platform}: the conversation's container is searched`);
    assert.match(said.at(-1), new RegExp(`^I can't find (?:Claude Code session|session) \`${sessionId}\``), `${platform}: refused in words: ${said.at(-1)}`);
    assert.notEqual(await getSession(entry.slug, threadKey), sessionId, `${platform}: nothing adopted from the daemon's own history`);

    scopes.length = 0;
    await send(`/resume ${sessionId}`, ADMIN);
    assert.deepEqual(scopes, [true], `${platform}: an admin's runtime`);
    assert.ok(said.at(-1).includes(`session \`${sessionId}\``), `${platform}: an admin finds it in the daemon's history: ${said.at(-1)}`);
    assert.equal(await getSession(entry.slug, threadKey), sessionId);

    // The race: the lane is idle at the first check and busy from the Nth.
    for (const busyFrom of [2, 3]) {
      const raceKey = `${threadKey}-race${busyFrom}`;
      let checks = 0;
      const lane = { work: () => ({ active: ++checks >= busyFrom ? [{ author: "U_SOMEONE", kind: "turn" }] : [], clearing: false }) };
      const replies = [];
      const raceId = `abcdef12-aaaa-4bbb-8ccc-12345678${platform === "msteams" ? "b" : "c"}${busyFrom}00`;
      writeFileSync(path.join(projectDir, `${raceId}.jsonl`), `${JSON.stringify({ type: "user", sessionId: raceId, cwd: workDir, message: { role: "user", content: "x" } })}\n`);
      const context = { intake: "platform-ingest", channelId: conversationId, slug: entry.slug, sessionKey: raceKey, actor: ADMIN, isAdmin: true, meta: { ...entry, platform }, lane };
      await COMMANDS.dispatch({ name: "resume", arg: raceId }, context, async (reply) => { replies.push(reply); });
      assert.deepEqual(replies, [{ kind: "resume-working" }], `${platform}: busy from check ${busyFrom}`);
      assert.notEqual(await getSession(entry.slug, raceKey), raceId, `${platform}: the running request keeps its session`);
      if (busyFrom === 2) assert.ok(!(await getThreadEngine(entry.slug, raceKey)), `${platform}: nothing was pinned either`);
    }
  }
} finally {
  mock.restoreAll();
}
