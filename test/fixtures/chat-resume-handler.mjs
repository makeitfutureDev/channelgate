// `/resume <session id>` typed on Microsoft Teams and Google Chat, through the real intake
// (platforms/ingest.js), for a Claude Code and a Codex session: the same core command Slack runs
// (gateway/session-commands.ts) adopts the session, and the next turn resumes it. A subprocess
// enables Node's module mock for just the runtime resolver, as slack-resume-handler.mjs does; the
// intake, transcript validation, session store and the next turn's orchestrator stay real.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "../helpers.js";

ensureTestEnv();
process.env.PATH = `${new URL("./", import.meta.url).pathname}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const actualResolver = await import("../../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("../runtime-fake.js");
const { saveSettings } = await import("../../src/config/settings.js");
const { setUser, getChannelEntry, patchChannelMeta } = await import("../../src/config/store.js");
const { getSession, getSessionRuntime } = await import("../../src/gateway/sessions.js");
const { getThreadEngine } = await import("../../src/gateway/thread-engine.js");
const { runMessage, setRuntimeResolver } = await import("../../src/gateway/run.js");
let resolver;
mock.module("../../src/runtimes/resolve.js", {
  namedExports: { ...actualResolver, resolveRuntime: (...args) => resolver(...args) },
});
const { createIngest } = await import("../../src/platforms/ingest.js");
const { createFakeRuntime } = await import("./fake-runtime-backend.js");
const { requireAdapter } = await import("../../src/engines/registry.js");
const { poolStats, abortPooled } = await import("../../src/engines/session-pool.js");
const { getDb } = await import("../../src/db/index.js");

const quiet = { error() {}, warn() {}, info() {}, log() {} };
try {
  for (const platform of ["msteams", "googlechat"]) {
    for (const engine of ["claude", "codex"]) {
      saveSettings({ engine, engineFallback: false, memoryReviewEvery: 0, composioMode: "personal", engineEnabled: { claude: true, codex: true } });
      const backend = createFakeRuntimeBackend();
      resolver = (slug, meta, options) => {
        const target = fakeTarget(backend, slug, meta, options);
        target.container.sharedHistory = !options?.audience;
        return target;
      };
      setRuntimeResolver(resolver);
      const name = `CHATRESUME${platform.toUpperCase()}${engine.toUpperCase()}`;
      const rawConversationId = platform === "googlechat" ? `spaces/${name}` : `19:${name.toLowerCase()}@thread.tacv2`;
      const conversationId = platform === "googlechat" ? `gchat:${rawConversationId}` : `teams:${rawConversationId}`;
      const threadKey = platform === "googlechat" ? `${rawConversationId}/threads/work` : "1000";
      const user = `U_CHAT_RESUME_${platform}_${engine}`;
      await setUser(user, { name: "Resume User", approved: true, isAdmin: true });
      const said = [];
      const connector = { platform, deliveryIdentity: `test:${name}`,
        async post({ text }) { said.push(text); return { conversationId: rawConversationId, messageId: `m-${said.length}`, threadKey }; },
        async edit({ text }) { said.push(text); } };
      const ingest = createIngest({ connector, log: quiet, diagnoseRunError: () => null, queueMemoryReview: () => null });
      let count = 0;
      const send = (text) => ingest({ platform, rawConversationId, conversationId, threadKey, isDM: false, kind: "channel", conversationName: name,
        userId: user, userName: "Resume User", mentionsBot: true, trigger: "message", messageId: `${name}-${++count}`, text, attachments: [], mentions: [] });

      // The first message registers the conversation; its folder is where a session must have been started.
      await send("/resume");
      assert.match(said.at(-1), /^No session in this thread yet/, `${platform}/${engine}: a bare /resume prints the terminal command's answer`);
      const entry = await getChannelEntry(conversationId);
      await patchChannelMeta(entry.slug, { engine });
      const sessionId = engine === "claude" ? "abcdef12-aaaa-4bbb-8ccc-12345678a" + (platform === "msteams" ? "bc" : "bd") : "abcdef12-aaaa-4bbb-8ccc-12345678b" + (platform === "msteams" ? "bc" : "bd");
      const target = resolver(entry.slug, { platform }, { isAdminAuthor: false, audience: { kind: "project" } });
      mkdirSync(target.cwd, { recursive: true });
      backend.inspectState = async (_target, { globs }) => {
        const directory = engine === "claude" ? "/home/agent/.claude/projects/channel" : "/home/agent/.codex/sessions/2026/11/25";
        if (!globs.some((glob) => glob.includes(sessionId) && glob.includes(engine === "claude" ? ".claude" : ".codex"))) return [];
        return [{ path: `${directory}/${engine === "codex" ? "rollout-" : ""}${sessionId}.jsonl`, mtimeMs: Date.now(),
          head: [JSON.stringify(engine === "claude"
            ? { type: "user", sessionId, cwd: target.cwd, message: { role: "user", content: "native context" } }
            : { type: "session_meta", payload: { id: sessionId, cwd: target.cwd } })] }];
      };

      // A harness the conversation does not approve: the settings layer refuses the pin, and the
      // session is not repointed.
      const other = engine === "claude" ? "codex" : "claude";
      await patchChannelMeta(entry.slug, { approvedEngines: [`harness:${other}`] });
      await send(`/resume ${sessionId}`);
      const refused = said.at(-1);
      assert.match(refused, /is not approved for this conversation/, `${platform}/${engine}: an unapproved harness is not adopted: ${refused}`);
      assert.notEqual(await getSession(entry.slug, threadKey), sessionId);
      await patchChannelMeta(entry.slug, { approvedEngines: null });

      await send(`/resume ${sessionId}`);
      assert.ok(said.at(-1).includes(`session \`${sessionId}\``), `${platform}/${engine}: adoption acknowledged: ${said.at(-1)}`);
      assert.equal(await getSession(entry.slug, threadKey), sessionId);
      assert.equal(await getThreadEngine(entry.slug, threadKey), engine, `${platform}/${engine}: the session is pinned to the license that holds it`);
      assert.equal((await getSessionRuntime(entry.slug, threadKey)).audience, target.container.name);
      // The pin is the settings layer's audited write, from this door.
      const audit = getDb().prepare("SELECT data FROM events WHERE event = 'thread_setting_changed' AND channel = ? ORDER BY id DESC LIMIT 1").get(conversationId);
      assert.equal(JSON.parse(audit.data).source, "chat-resume");
      assert.ok(getDb().prepare("SELECT 1 FROM events WHERE event = 'session_adopted' AND channel = ?").get(conversationId), "the adoption is audited");

      // The command pasted back after the session was continued in a terminal (the reply footer's
      // command writes the same session file): the thread already holds that session, so nothing is
      // re-pinned, but a warm process holding the session as it was goes, and the answer says the
      // next message reads the saved history. A warm process exists only where the harness keeps one.
      const poolKey = `${entry.slug}::${threadKey}`;
      const warmHarness = requireAdapter(engine).supports?.warmPool === true;
      if (warmHarness) {
        const rt = createFakeRuntime();
        const warmTarget = rt.target();
        const spawn = rt.backend.spawn;
        rt.backend.spawn = (runtime, spec) => {
          const child = spawn(runtime, spec);
          child.stdin.on("data", () => queueMicrotask(() => child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", result: "before the terminal", session_id: sessionId })}\n`)));
          return child;
        };
        await requireAdapter(engine).run({ target: warmTarget, cwd: warmTarget.cwd, prompt: "warm", session: { id: sessionId, fresh: false },
          runtime: { poolKey, keepAliveMs: 60_000, timeoutMs: 60_000 } });
        assert.ok(poolStats().keys.includes(poolKey), `${platform}/${engine}: the thread has a warm process before the paste`);
      }
      await send(`/resume ${sessionId}`);
      assert.match(said.at(-1), /already continues session .*saved history/s, `${platform}/${engine}: the paste says what happens: ${said.at(-1)}`);
      assert.doesNotMatch(said.at(-1), /just send your next message/);
      assert.equal(poolStats().keys.includes(poolKey), false, `${platform}/${engine}: no warm process keeps the older copy of the session`);
      assert.equal(await getSession(entry.slug, threadKey), sessionId);
      assert.equal(await getThreadEngine(entry.slug, threadKey), engine);
      const reloaded = getDb().prepare("SELECT data FROM events WHERE event = 'session_reloaded' AND channel = ? ORDER BY id DESC LIMIT 1").get(conversationId);
      assert.ok(reloaded, `${platform}/${engine}: the reload is audited`);
      assert.deepEqual([JSON.parse(reloaded.data).session, JSON.parse(reloaded.data).warm], [sessionId, warmHarness]);
      abortPooled(poolKey);

      // The next turn resumes the adopted session.
      const next = await runMessage({ channelId: conversationId, authorId: user, text: "Continue the native conversation", threadKey, origin: `${platform}_foreground`, privateAccess: false, preferCold: true });
      assert.equal(next.sessionId, sessionId, `${platform}/${engine}: adoption survives the next turn`);
      const args = backend.calls.spawn.at(-1).args;
      assert.ok(args.includes(sessionId));
      assert.ok(args.includes(engine === "claude" ? "-r" : "resume"));
    }
  }
} finally {
  setRuntimeResolver(null);
  mock.restoreAll();
}
