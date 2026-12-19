// Child of test/slack-runtime-doors-characterization.test.ts: what `/resume <id>` leaves in the
// thread's runtime pins. Node's module mock replaces only the handler's runtime resolver (as in
// slack-resume-handler.mjs); the handler, the transcript lookup and the stores are real. The
// record goes to stdout after a marker line.
import { mock } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ensureTestEnv } from "../helpers.js";

ensureTestEnv();
process.env.PATH = `${new URL("./", import.meta.url).pathname}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const actualResolver = await import("../../src/runtimes/resolve.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("../runtime-fake.js");
const { getDb } = await import("../../src/db/index.js");
const { saveSettings, getEngineEnabledMap } = await import("../../src/config/settings.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../../src/config/store.js");
const { createLicense } = await import("../../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../../src/engines/license-state.js");
const { setThreadEngine, setThreadModel, setThreadEffort } = await import("../../src/gateway/thread-engine.js");
const { setRuntimeResolver } = await import("../../src/gateway/run.js");
let resolver;
mock.module("../../src/runtimes/resolve.js", {
  namedExports: { ...actualResolver, resolveRuntime: (...args) => resolver(...args) },
});
const { processMessageEvent } = await import("../../src/slack/message-pipeline.js");

const AUDITED = ["channel_meta_changed", "channel_runtime_updated", "thread_runtime_updated", "thread_setting_changed"];
const db = getDb();
const steps = [];
try {
  saveSettings({ engine: "claude", engineFallback: false, memoryReviewEvery: 0, composioMode: "personal", engineEnabled: { claude: true, codex: true } });
  const user = "U_RESUME_PINS";
  await setUser(user, { name: "Resume User", approved: true, isAdmin: true });
  // [the session's harness, the thread's pin before the command]
  // Two more Codex licenses beside the default sign-in, for the cases that name one: the record
  // names them by label, because their ids are minted per run.
  const jwt = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "business", chatgpt_account_id: "rtd" } })).toString("base64url")}.fixture`;
  const [work, second] = ["Work", "Second"].map((label) => {
    const license = createLicense({ kind: "codex-login", label: `${label} seat`, type: "business" });
    mkdirSync(licenseLoginHome(license.id), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(licenseLoginHome(license.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt, refresh_token: "fixture-refresh", account_id: "rtd" } }), { mode: 0o600 });
    return license.id;
  });
  const named = (value) => JSON.parse(JSON.stringify(value).replaceAll(work, "<work>").replaceAll(second, "<second>"));
  // [the license the session belongs to, the thread's pin before the command, licenses switched off since]
  const cases = [
    ["claude", { engine: "codex", model: "gpt-6.1-terra", effort: "low" }],
    ["claude", { engine: "claude", model: "claude-opus-5-5", effort: "high" }],
    ["codex", { engine: "claude", model: "claude-opus-5-5", effort: "high" }],
    ["codex", { engine: "", model: "", effort: "" }],
    [work, { engine: work, licensePool: "any", model: "gpt-6.1-terra", effort: "low" }],
    [work, { engine: work, licensePool: [second], model: "", effort: "" }],
    [work, { engine: work, licensePool: [second], model: "", effort: "" }, [second]],
    [work, { engine: "codex", licensePool: [work, second], model: "gpt-6.1-terra", effort: "" }],
    ["codex", { engine: work, licensePool: "any", model: "", effort: "high" }],
  ];
  for (const [index, [license, before, off = []]] of cases.entries()) {
    const engine = license === "claude" ? "claude" : "codex";
    saveSettings({ engineEnabled: { ...getEngineEnabledMap(), ...Object.fromEntries([work, second].map((id) => [id, !off.includes(id)])) } });
    const backend = createFakeRuntimeBackend();
    resolver = (slug, meta, options) => {
      const target = fakeTarget(backend, slug, meta, options);
      target.container.sharedHistory = true;
      return target;
    };
    setRuntimeResolver(resolver);
    const channel = `D_RESUME_PINS_${index}`;
    const entry = await upsertChannelEntry(channel, { name: `resume-pins-${index}`, type: "im", isDM: true });
    const meta = { channelId: channel, name: entry.name, type: "im", isDM: true, template: "custom", engine: "claude", allowedMcps: [], platform: "slack" };
    await saveChannelMeta(entry.slug, meta);
    const target = resolver(entry.slug, meta, { isAdminAuthor: true });
    mkdirSync(target.cwd, { recursive: true });
    // A session lives in one thread, so every case adopts its own.
    const sessionId = `abcdef12-aaaa-4bbb-8ccc-12345678900${index}`;
    // The store asked is this license's own: an added license keeps its transcripts in a
    // directory named after it, a harness's own sign-in in the harness's.
    const holds = (glob) => (license === engine ? glob.includes(engine === "claude" ? ".claude" : ".codex") && ![work, second].some((id) => glob.includes(id)) : glob.includes(license));
    backend.inspectState = async (_target, { globs }) => {
      const directory = engine === "claude" ? "/home/agent/.claude/projects/channel" : "/home/agent/.codex/sessions/2026/11/25";
      if (!globs.some((glob) => glob.includes(sessionId) && holds(glob))) return [];
      return [{ path: `${directory}/${engine === "codex" ? "rollout-" : ""}${sessionId}.jsonl`, mtimeMs: Date.now(),
        head: [JSON.stringify(engine === "claude"
          ? { type: "user", sessionId, cwd: target.cwd, message: { role: "user", content: "native context" } }
          : { type: "session_meta", payload: { id: sessionId, cwd: target.cwd } })] }];
    };
    const threadKey = "1907.001";
    if (before.engine) await setThreadEngine(entry.slug, threadKey, before.engine, { licensePool: before.licensePool || "" });
    await setThreadModel(entry.slug, threadKey, before.model);
    await setThreadEffort(entry.slug, threadKey, before.effort);
    const posted = [];
    const client = {
      chat: { postMessage: async (message) => { posted.push(message); return { ok: true, ts: "2000.001" }; } },
      users: { info: async () => ({ user: { id: user, real_name: "Resume User" } }) },
      conversations: { replies: async () => ({ ok: true, messages: [] }) },
    };
    const mark = Number(db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get().id);
    await processMessageEvent({ type: "message", channel, channel_type: "im", user, thread_ts: threadKey, ts: "1907.002", text: `/resume ${sessionId}` }, client, { botUserId: "UBOT" });
    steps.push(named({
      step: `a ${engine} session${license === engine ? "" : ` of ${license}`} into a thread pinned ${JSON.stringify(before)}${off.length ? `, with ${off.join(", ")} switched off since` : ""}`,
      adopted: posted.some((message) => String(message.text).includes(`session \`${sessionId}\``)),
      // What a command that adopted nothing answered instead.
      ...(posted.some((message) => String(message.text).includes(`session \`${sessionId}\``)) ? {} : { said: posted.map((message) => String(message.text).replaceAll(sessionId, "<session>")) }),
      thread: db.prepare("SELECT kind, value FROM thread_overrides WHERE slug = ? AND thread_key = ? ORDER BY kind").all(entry.slug, threadKey).map((row) => `${row.kind}=${row.value}`),
      events: db.prepare(`SELECT event, channel, author, slug, data FROM events WHERE id > ? AND event IN (${AUDITED.map(() => "?").join(",")}) ORDER BY id`)
        .all(mark, ...AUDITED).map((row) => ({ event: row.event, channel: row.channel, author: row.author, slug: row.slug, data: row.data ? JSON.parse(row.data) : null })),
    }));
  }
} finally {
  setRuntimeResolver(null);
  mock.restoreAll();
}
process.stdout.write(`\n@@RECORD@@${JSON.stringify(steps)}\n`);
