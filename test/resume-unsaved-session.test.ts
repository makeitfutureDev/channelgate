// A new thread's session id is saved BEFORE the engine runs (sessions.js resolveSession), and the
// harness writes its own session only once the turn really starts — Claude Code its transcript,
// Codex an id of its own. A request stopped during startup therefore leaves a row naming nothing,
// and the resume controls used to offer that id as a session to open in a terminal, where the
// harness refused it. They now ask the harness's own store first (session-adopt.js probeSession,
// through SESSION_LOCATORS) and, only when every place was searched and none holds it, say there
// is nothing to open yet. A lookup that cannot see somewhere keeps today's answer.
import test from "node:test";
import assert from "node:assert/strict";
import { glob, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { createFakeRuntimeBackend, fakeContainerPath, fakeTarget, useFakeRuntime } = await import("./runtime-fake.js");
const { saveSettings } = await import("../src/config/settings.js");
const { upsertChannelEntry, getChannelMeta } = await import("../src/config/store.js");
const { resolveSession, saveSession } = await import("../src/gateway/sessions.js");
const { sessionRuntimeStamp } = await import("../src/gateway/session-runtime.js");
const adopt = await import("../src/gateway/session-adopt.js");
const { HARNESS_IDS } = await import("../src/engines/license-state.js");
const { resolveResumeSession, resumeReplyForThread } = await import("../src/gateway/resume-session.ts");
const { unsavedSessionReply } = await import("../src/gateway/resume-command.ts");
const { runResumeCommand } = await import("../src/gateway/session-commands.ts");
const { buildMenuResumeView } = await import("../src/slack/menu.js");

type Row = Record<string, unknown>;
type Target = Row & { container: Row; artifactDir: string };

// The fake container backend, with the read-only `inspectState` the real one has: globs expanded
// in the fake's stand-in filesystem, answered with in-container paths and opening lines.
const backend = createFakeRuntimeBackend();
let inspectError = "";
let inspected = 0;
(backend as Row).inspectState = async (target: Target, { globs = [] }: { globs?: string[] } = {}) => {
  inspected += 1;
  if (inspectError) throw new Error(inspectError);
  const out = [];
  for (const pattern of globs) {
    for await (const file of glob(fakeContainerPath(target, pattern))) {
      const head = (await readFile(String(file), "utf8")).split("\n").slice(0, 50);
      const inside = `/${path.relative(fakeContainerPath(target, "/"), String(file))}`;
      out.push({ path: inside, mtimeMs: (await stat(String(file))).mtimeMs, head });
    }
  }
  return out;
};
// It also points the resume controls' own runtime lookup at this backend.
await useFakeRuntime(backend);
saveSettings({ engine: "claude", engineEnabled: { claude: true, codex: true } });

const ADMIN = { isAdminAuthor: true };
async function plant(file: string, record: Row): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(record)}\n`);
}
// Where each harness writes a session, relative to its state dir.
function transcriptRel(engine: string, sessionId: string, cwd: string): { rel: string; record: Row } {
  return engine === "codex"
    ? { rel: `sessions/2026/12/08/rollout-2026-12-08T10-00-00-${sessionId}.jsonl`, record: { type: "session_meta", payload: { id: sessionId, cwd } } }
    : { rel: `projects/${adopt.claudeProjectDirName(cwd)}/${sessionId}.jsonl`, record: { type: "user", sessionId, cwd } };
}
async function plantInContainer(target: Target, engine: string, sessionId: string): Promise<void> {
  const stateDir = String(engine === "codex" ? target.container.codexHome : target.container.claudeConfigDir);
  const { rel, record } = transcriptRel(engine, sessionId, String(target.cwd));
  await plant(fakeContainerPath(target, path.posix.join(stateDir, rel)), record);
}

// A thread whose request stopped while the engine was starting: the run stage's own resolveSession
// saved the id stamped with the lane's runtime, and the harness wrote nothing.
async function stoppedThread(engine: string, name: string) {
  saveSettings({ engine, engineEnabled: { claude: true, codex: true } });
  const entry = await upsertChannelEntry(`C_RESUME_UNSAVED_${name}`, { name: `resume-unsaved-${name.toLowerCase()}`, type: "channel", isDM: false });
  const meta = ((await getChannelMeta(entry.slug)) || {}) as Row;
  const target = fakeTarget(backend, entry.slug, meta, { isAdminAuthor: true }) as Target;
  const thread = "8100.001";
  const { sessionId, isNew } = await resolveSession(entry.slug, thread, engine, sessionRuntimeStamp(target, engine));
  assert.equal(isNew, true);
  return { entry, meta, target, thread, sessionId };
}

async function bareResume(at: { entry: { slug: string }; meta: Row; thread: string }, lane: Row | null = null): Promise<string> {
  const said: string[] = [];
  const context = { slug: at.entry.slug, sessionKey: at.thread, meta: at.meta, isAdmin: true, intake: "slack-pipeline", actor: "U_RESUME_UNSAVED" };
  await runResumeCommand(context as never, lane as never, "", async (reply: { kind: string; text?: string }) => { said.push(reply.kind === "said" ? String(reply.text) : reply.kind); });
  assert.equal(said.length, 1);
  return said[0];
}

test("the native lookup covers every harness the locator table covers", () => {
  assert.deepEqual(Object.keys(adopt.SESSION_LOCATORS), HARNESS_IDS.filter((id: string) => id !== "agy"));
});

for (const engine of ["claude", "codex"]) {
  test(`${engine}: a bare /resume after a request stopped before the session was saved offers no id and says why`, async () => {
    const at = await stoppedThread(engine, `STOPPED_${engine.toUpperCase()}`);
    const reply = await bareResume(at);
    assert.equal(reply, unsavedSessionReply(engine));
    assert.ok(!reply.includes(at.sessionId), "the unsaved id is not offered");
    assert.match(reply, /stopped before .+ saved its session/);
    assert.match(reply, /next message here starts a fresh session that carries the thread's history/);
    // The same answer from the shared resolution the other resume controls read.
    assert.equal(await resumeReplyForThread({ entry: at.entry, meta: at.meta, ...ADMIN }, at.thread), unsavedSessionReply(engine));
    const full = await resolveResumeSession({ entry: at.entry, meta: at.meta, ...ADMIN, native: "full" }, at.thread);
    assert.equal(full.unsaved, true);
    assert.equal(full.sessionId, "");
    assert.equal(full.command, "");
  });

  test(`${engine}: with the session written in the container the id is offered as before`, async () => {
    const at = await stoppedThread(engine, `WRITTEN_${engine.toUpperCase()}`);
    await plantInContainer(at.target, engine, at.sessionId);
    const reply = await bareResume(at);
    assert.ok(reply.includes(at.sessionId), reply);
    const resume = await resolveResumeSession({ entry: at.entry, meta: at.meta, ...ADMIN, native: "full" }, at.thread);
    assert.equal(resume.unsaved, undefined);
    assert.ok(resume.command.includes(at.sessionId));
    assert.ok(reply.includes(resume.command));
  });

  test(`${engine}: a lookup that cannot see the container keeps today's answer`, async () => {
    const at = await stoppedThread(engine, `UNKNOWN_${engine.toUpperCase()}`);
    // The menu and the settings pages never start a container: the container store is not read,
    // so nothing is known, and the stored id is offered exactly as it was.
    const before = inspected;
    const cheap = await resolveResumeSession({ entry: at.entry, meta: at.meta, ...ADMIN }, at.thread);
    assert.equal(inspected, before, "no container was asked");
    assert.equal(cheap.unsaved, undefined);
    assert.ok(cheap.command.includes(at.sessionId));
    const menu = await buildMenuResumeView({ entry: at.entry, meta: at.meta, userIsAdmin: true }, at.thread) as { blocks: { text: { text: string } }[] };
    assert.ok(menu.blocks[0].text.text.includes(at.sessionId));
    // A container that cannot be read answers nothing either.
    inspectError = "container would not start";
    try {
      assert.ok((await bareResume(at)).includes(at.sessionId));
    } finally {
      inspectError = "";
    }
    // A turn of this session still running: its transcript may not be written yet.
    const busy = { work: () => ({ active: [{ author: "U_RESUME_UNSAVED", kind: "turn" }], clearing: false }) };
    assert.ok((await bareResume(at, busy)).includes(at.sessionId));
    // And the probe itself says why it does not decide.
    assert.equal(await adopt.probeSession(engine, at.sessionId, { target: at.target, meta: at.meta, allowStart: false }), "unknown");
    assert.equal(await adopt.probeSession(engine, at.sessionId, { target: at.target, meta: at.meta, allowStart: true }), "missing");
  });
}

test("a host-stamped session (a /sudo thread) is looked for in the daemon's own stores", async () => {
  for (const engine of ["claude", "codex"]) {
    saveSettings({ engine, engineEnabled: { claude: true, codex: true } });
    const entry = await upsertChannelEntry(`C_RESUME_HOST_${engine.toUpperCase()}`, { name: `resume-host-${engine}`, type: "channel", isDM: false });
    const meta = ((await getChannelMeta(entry.slug)) || {}) as Row;
    const thread = "8200.001";
    const sessionId = engine === "codex" ? "019b0000-1111-7222-8333-944455556666" : "2c1d0e9f-8a7b-4c6d-9e5f-403122334455";
    await saveSession(entry.slug, thread, sessionId, engine, null, JSON.stringify({ backend: "host", scope: "admin" }));
    // Nothing on the host: readable without starting anything, so even the menu's check decides.
    const missing = await resolveResumeSession({ entry, meta, ...ADMIN }, thread);
    assert.equal(missing.unsaved, true, engine);
    const stateDir = String(engine === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR);
    const { rel, record } = transcriptRel(engine, sessionId, tempDir("cg-resume-host-work-"));
    await plant(path.join(stateDir, rel), record);
    const found = await resolveResumeSession({ entry, meta, ...ADMIN }, thread);
    assert.equal(found.unsaved, undefined, engine);
    assert.equal(found.sessionId, sessionId);
  }
});

test("the probe answers per harness through the locator table, and never guesses", async () => {
  const state = tempDir("cg-resume-probe-");
  const dirs = { claude: path.join(state, "claude"), codex: path.join(state, "codex") };
  const ids = { claude: "3d2e1f0a-9b8c-4d7e-8f6a-514233445566", codex: "019b1111-2222-7333-8444-955566667777" };
  for (const engine of ["claude", "codex"] as const) {
    assert.equal(await adopt.probeSession(engine, ids[engine], { dirs }), "missing", engine);
    const { rel, record } = transcriptRel(engine, ids[engine], "/work");
    await plant(path.join(dirs[engine], rel), record);
    assert.equal(await adopt.probeSession(engine, ids[engine], { dirs }), "found", engine);
  }
  // An engine with no locator, and an id the lookups refuse, are not judged.
  assert.equal(await adopt.probeSession("unknown-engine", ids.claude, { dirs }), "unknown");
  assert.equal(await adopt.probeSession("claude", "../etc/passwd", { dirs }), "unknown");
});
