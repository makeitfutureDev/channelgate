// The turn half of the container runtime: what runMessage does with the RuntimeTarget it resolves
// once per turn. Driven end-to-end through a FAKE backend (test/runtime-fake.js) so the ordering
// guarantees are observed rather than inferred — the real backend needs docker, an image and a
// permissive kernel, none of which a test suite may require.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
const scratch = ensureTestEnv();
// Every Claude turn authenticates with a RELAY of the gateway's resolved login (see
// src/gateway/claude-login.js + claude-token-relay.js). Seed BOTH candidate files, in the state the
// live gateways were actually found in: an engine-home copy whose session hard-expired, and a valid
// operator login beside it. The operator's must win — that is the whole point of the resolver —
// and it is what lets these turns reach the seams the tests below assert on.
const OPERATOR_RELAY_TOKEN = "sk-ant-oat01-operator-relay";
{
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { claudeCredentialsFile } = await import("../src/runtimes/container/credentials.js");
  const { operatorClaudeConfigDir } = await import("../src/gateway/claude-login.js");
  const write = (file, oauth) => {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ claudeAiOauth: oauth }), { mode: 0o600 });
  };
  write(claudeCredentialsFile(), { accessToken: "sk-ant-oat01-stale-engine-home", expiresAt: Date.now() - 3600_000, refreshTokenExpiresAt: Date.now() - 3600_000 });
  write(path.join(operatorClaudeConfigDir(), ".credentials.json"), { accessToken: OPERATOR_RELAY_TOKEN, expiresAt: Date.now() + 4 * 3600_000, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3600_000 });
}
process.env.CG_WORKSPACE_DIR = path.join(scratch, "runtime-run-workspaces");

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, setRuntimeResolver, runArtifactRoot } = await import("../src/gateway/run.js");
const { getSessionRuntime, getSession, getSessionEngine, saveSession } = await import("../src/gateway/sessions.js");
const { readEvents } = await import("../src/util/logger.js");
const { runTmpDir } = await import("../src/config/paths.js");
const { hostClaudeStateDir } = await import("../src/engines/host-state.js");
const { resolveRuntime } = await import("../src/runtimes/resolve.js");
const { localRuntimeTarget } = await import("../src/engines/runtime-target.js");
const { createFakeRuntimeBackend, fakeContainerPath, fakeTarget, FAKE_IMAGE } = await import("./runtime-fake.js");

test("deleted personal grants do not block subsequent Claude or Codex turns", async (t) => {
  const { createLocalSkill, deleteOwnSkill } = await import("../src/gateway/skills/authoring.js");
  const { getSkill, listRevisions, restoreSkill } = await import("../src/gateway/skills/catalog.js");
  const { getUser } = await import("../src/config/store.js");
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  await setUser("U_RT", { skills: [] });
  t.after(() => setUser("U_RT", { skills: [] }));
  const names = ["deleted-personal-one", "deleted-personal-two"];
  for (const name of names) {
    const created = await createLocalSkill({ slug: name, createdBy: "U_RT", personal: true, publish: false,
      files: [{ path: "SKILL.md", content: `---\nname: ${name}\ndescription: Private deletion fixture\n---\nPRIVATE-DELETED-BODY\n` }] });
    deleteOwnSkill({ skill: created.skill, userId: "U_RT" });
    assert.equal(getSkill(name).deleted, true);
    assert.equal(listRevisions(created.skill.id).length, 1, "deletion preserves revision history");
  }
  assert.deepEqual((await getUser("U_RT")).skills, names, "stored tombstone grants remain restorable");
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend();
    const resolved = [];
    useBackend(backend, { record: resolved });
    const id = `C_RT_DELETED_${engine.toUpperCase()}`;
    await channel(id, `rt-deleted-${engine}`, { engine });
    for (const text of ["hello after deletion", "continue after deletion"]) {
      const result = await runMessage({ channelId: id, authorId: "U_RT", text, threadKey: "9200.001", origin: "slack_foreground", preferCold: true });
      assert.equal(result.engine, engine);
      assert.match(result.content, /stub.*reply/i);
    }
    assert.equal(backend.calls.spawn.length, 2, "fresh and resumed turns reach the configured engine");
    assert.ok(resolved.length > 0);
    assert.ok(resolved.every((meta) => !meta.skills.some((name) => names.includes(name))), "deleted instructions are absent from every runtime preparation");
  }
  restoreSkill(names[0]);
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend();
    const resolved = [];
    useBackend(backend, { record: resolved });
    await runMessage({ channelId: `C_RT_DELETED_${engine.toUpperCase()}`, authorId: "U_RT", text: "hello after restoration", threadKey: "9200.001", origin: "slack_foreground", preferCold: true });
    assert.equal(backend.calls.spawn.length, 1);
    assert.ok(resolved.every((meta) => meta.skills.includes(names[0]) && !meta.skills.includes(names[1])), "catalog restoration reactivates only the restored retained grant");
  }
  assert.deepEqual((await getUser("U_RT")).skills, names, "run preparation never mutates stored grants");
});

async function channel(id, name, meta = {}) {
  await setUser("U_RT", { name: "Runtime User", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(id, { name, type: "channel" });
  const full = { channelId: id, name, type: "channel", template: "custom", engine: "claude", allowedMcps: [], platform: "slack", ...meta };
  await saveChannelMeta(entry.slug, full);
  await mkdir(resolveRuntime(entry.slug, full).cwd, { recursive: true });
  return { entry, meta: full };
}

test("missing personal grants and dependencies warn while both engines answer fresh and resumed turns", async (t) => {
  const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
  const { getUser } = await import("../src/config/store.js");
  const valid = "rt-partial-personal-valid";
  const missing = "rt-partial-personal-missing";
  const dependency = "rt-partial-personal-dependency";
  putSkillRevision({ visibility: "personal", createdBy: "U_RT", files: [{ path: "SKILL.md",
    content: `---\nname: ${valid}\ndescription: Available private fixture\nrequires: [${dependency}]\n---\nPRIVATE-AVAILABLE-BODY\n` }] });
  const names = [valid, missing];
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  await setUser("U_RT", { skills: names });
  t.after(() => setUser("U_RT", { skills: [] }));
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend();
    useBackend(backend);
    const id = `C_RT_PARTIAL_${engine.toUpperCase()}`;
    await channel(id, `rt-partial-${engine}`, { engine });
    for (const text of ["hello with available skills", "continue with available skills"]) {
      const events = [];
      const result = await runMessage({ channelId: id, authorId: "U_RT", text, threadKey: "partial.001",
        origin: "slack_foreground", preferCold: true, onEvent: (event) => events.push({ ...event, spawnsBefore: backend.calls.spawn.length }) });
      assert.equal(result.engine, engine);
      assert.match(result.content, /Continuing with the available skills\.[\s\S]*stub.*reply/i);
      assert.ok(result.content.includes(missing) && result.content.includes(dependency));
      const notes = events.filter((event) => event.kind === "answer_note" && event.text.includes(missing));
      assert.equal(notes.length, 1, "one streamed warning accompanies the authoritative answer");
      assert.equal(notes[0].spawnsBefore, backend.calls.spawn.length - 1, "warning precedes this turn's engine spawn");
    }
    assert.equal(backend.calls.spawn.length, 2);
    if (engine === "claude") assert.ok(backend.calls.spawn.every((call) => call.args.some((arg) => String(arg).includes("user-grants-plugin"))));
    else assert.ok(backend.calls.spawn.every((call) => call.args.some((arg) => String(arg).includes(valid))));
  }
  assert.deepEqual((await getUser("U_RT")).skills, names, "omissions never rewrite stored grants");
});

test("unavailable personal skill warning survives either cross-engine fallback", async (t) => {
  const missing = "rt-fallback-personal-missing";
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: true, codexEnabled: true });
  await setUser("U_RT", { skills: [missing] });
  t.after(() => setUser("U_RT", { skills: [] }));
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend();
    useBackend(backend);
    const id = `C_RT_PARTIAL_FB_${engine.toUpperCase()}`;
    await channel(id, `rt-partial-fallback-${engine}`, { engine });
    const events = [];
    const result = await runMessage({ channelId: id, authorId: "U_RT", text: `${engine.toUpperCase()}_STUB_LIMIT_FAIL_SAFE`,
      threadKey: "partial-fallback.001", origin: "slack_foreground", preferCold: true, onEvent: (event) => events.push(event) });
    assert.equal(result.fellBack, true);
    assert.equal(result.engine, engine === "claude" ? "codex" : "claude");
    assert.match(result.content, /Continuing with the available skills\.[\s\S]*stub.*reply/i);
    assert.equal(result.content.split(missing).length - 1, 1);
    assert.equal(events.filter((event) => event.kind === "answer_note" && event.text.includes(missing)).length, 1);
    assert.equal(backend.calls.spawn.length, 2);
  }
});

test("Claude, Codex and both Qwen engines prepare the nested Claude login before fresh and resumed spawns", async () => {
  saveSettings({ memoryReviewEvery: 0, engineFallback: false, codexEnabled: true,
    engineEnabled: { claude: true, codex: true, qwen: true, "qwen-eu": true },
    qwenApiKey: "fake-qwen", qwenEuApiKey: "fake-qwen-eu", qwenEuBaseUrl: "https://qwen-eu.invalid/apps/anthropic" });
  try {
    for (const engine of ["claude", "codex", "qwen", "qwen-eu"]) {
      const backend = createFakeRuntimeBackend({ egress: { active: true, mode: "proxy", network: "none" } });
      const writes = [];
      backend.writeHomeFile = async (_, file) => writes.push({ ...file, spawnsBefore: backend.calls.spawn.length });
      useBackend(backend);
      const id = `C_RT_NESTED_${engine.toUpperCase()}`;
      await channel(id, `rt-nested-${engine}`, { engine, allowBash: true, allowNetwork: true });
      for (const text of ["hello", "continue"]) {
        const result = await runMessage({ channelId: id, authorId: "U_RT", text, threadKey: "nested.001", origin: "slack_foreground", preferCold: true });
        assert.equal(result.engine, engine);
      }
      assert.equal(writes.length, 4, "login and launcher refreshed before each spawn");
      assert.deepEqual(writes.map((entry) => entry.spawnsBefore), [0, 0, 1, 1]);
      assert.ok(writes[0].body.includes("cgph_r"));
      assert.ok(!JSON.stringify(writes).includes(OPERATOR_RELAY_TOKEN));
      assert.equal(backend.calls.spawn.length, 2);
      if (engine.startsWith("qwen")) {
        assert.ok(backend.calls.spawn.every((call) => call.cmd === "/usr/local/bin/claude"));
        assert.ok(backend.calls.spawn.every((call) => !call.env.CLAUDE_CODE_OAUTH_TOKEN));
      }
    }
  } finally {
    saveSettings({ engineEnabled: undefined, qwenApiKey: "", qwenEuApiKey: "", qwenEuBaseUrl: "" });
  }
});

// Route every turn in a test through `backend`, with the real resolver supplying the paths.
function useBackend(backend, { record = null } = {}) {
  setRuntimeResolver((slug, meta, options) => {
    record?.push(meta);
    return fakeTarget(backend, slug, meta, options);
  });
}

// A thread that last ran on the HOST — what every session row from before the container runtime
// looks like. The fixture stamps the state directly so this test can isolate host→container carry
// from the sudo admission path, then plants the transcript where a direct host turn writes it.
async function hostThread(channelId, threadKey, { entry, meta }) {
  await setUser("U_RT", { isAdmin: true });
  useBackend(createFakeRuntimeBackend());
  const first = await runMessage({ channelId, authorId: "U_RT", text: "one", threadKey, origin: "slack_foreground", preferCold: true });
  await saveSession(entry.slug, threadKey, first.sessionId, "claude", null, JSON.stringify({ backend: "host", fingerprint: "host", image: "" }));
  assert.equal((await getSessionRuntime(entry.slug, threadKey)).backend, "host");
  const key = resolveRuntime(entry.slug, meta).cwd.replace(/[^a-zA-Z0-9]/g, "-");
  const projects = path.join(hostClaudeStateDir(), "projects", key);
  await mkdir(path.join(projects, first.sessionId), { recursive: true });
  await writeFile(path.join(projects, `${first.sessionId}.jsonl`), "host transcript\n");
  await writeFile(path.join(projects, first.sessionId, "sub.jsonl"), "subagent\n");
  return { sessionId: first.sessionId, key };
}

test.afterEach(() => setRuntimeResolver(null));

test("Claude and Codex keep shared channel sessions across admin and member turns", async () => {
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend();
    setRuntimeResolver((slug, meta, options) => {
      const target = fakeTarget(backend, slug, meta, options);
      target.container.sharedHistory = true;
      return target;
    });
    const channelId = `C_SHARED_HISTORY_${engine.toUpperCase()}`;
    const { entry } = await channel(channelId, `shared-history-${engine}`, { engine });
    const sessions = [];
    for (const isAdmin of [true, false, true]) {
      await setUser("U_RT", { approved: true, isAdmin });
      const result = await runMessage({ channelId, authorId: "U_RT", text: "continue the channel conversation", threadKey: "9400.001", origin: "slack_foreground", preferCold: true });
      sessions.push(result.sessionId);
      const stamp = await getSessionRuntime(entry.slug, "9400.001");
      assert.equal(stamp.scope, isAdmin ? "admin" : "project");
      assert.equal(stamp.history, "channel-v1");
    }
    assert.equal(new Set(sessions).size, 1, `${engine}: role changes must retain the native conversation`);
    assert.equal(backend.calls.spawn.length, 3, "all three turns answer without a resume-heal retry");
  }
});

test("added Claude and Codex licenses resume one session across authors without chat history", async () => {
  const { createLicense } = await import("../src/config/engine-licenses.js");
  const { licenseLoginHome } = await import("../src/engines/license-state.js");
  saveSettings({ engineLicenses: [], memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  try {
    for (const harness of ["claude", "codex"]) {
      const license = createLicense({ kind: `${harness}-login`, label: `Shared ${harness} seat`, type: "subscription" });
      const home = licenseLoginHome(license.id);
      await mkdir(home, { recursive: true });
      const expiresAt = Date.now() + 86400000;
      if (harness === "claude") {
        await writeFile(path.join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-shared-seat-fixture", expiresAt } }));
      } else {
        const token = `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000), "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "shared-seat" } })).toString("base64url")}.fixture`;
        await writeFile(path.join(home, "auth.json"), JSON.stringify({ tokens: { access_token: token, refresh_token: "fixture", account_id: "shared-seat" } }));
      }
      const backend = createFakeRuntimeBackend(harness === "claude" ? { egress: { active: true, mode: "proxy", network: "none" } } : {});
      const targets = [];
      setRuntimeResolver((slug, meta, options) => {
        const target = fakeTarget(backend, slug, meta, options);
        target.container.sharedHistory = true;
        targets.push(target);
        return target;
      });
      const id = `C_LICENSE_HISTORY_${harness.toUpperCase()}`;
      const { entry } = await channel(id, `license-history-${harness}`, { engine: license.id });
      await (await import("../src/gateway/thread-engine.js")).setThreadEngine(entry.slug, "9402.001", license.id);
      await setUser("U_HISTORY_ADMIN", { approved: true, isAdmin: true });
      await setUser("U_HISTORY_MEMBER", { approved: true, isAdmin: false });
      let historyReads = 0;
      const sessions = [];
      for (const authorId of ["U_HISTORY_ADMIN", "U_HISTORY_MEMBER", "U_HISTORY_ADMIN"]) {
        const result = await runMessage({ channelId: id, authorId, text: "continue the same conversation", threadKey: "9402.001", origin: "slack_foreground", preferCold: true,
          getFallbackContext: async () => { historyReads++; throw Object.assign(new Error("Google Chat history scope unavailable"), { code: "ESCOPE" }); } });
        assert.equal(result.engine, license.id);
        assert.match(result.content, /stub.*reply/i);
        sessions.push(result.sessionId);
        assert.equal((await getSessionRuntime(entry.slug, "9402.001")).history, "channel-v1");
      }
      assert.equal(new Set(sessions).size, 1, `${harness}: license sessions survive author changes`);
      assert.equal(historyReads, 0, "native continuation never depends on chat API permission");
      assert.deepEqual(targets.map(t => t.runtimeScope), ["admin", "project", "admin"]);
      assert.equal(backend.calls.spawn.length, 3, "no fresh-session heal retry");
      // Old admin-only native state must never be treated as already shared after the upgrade.
      await saveSession(entry.slug, "9402.002", "legacy-private-admin-session", license.id, null,
        JSON.stringify({ backend: "container", scope: "admin", history: "" }));
      let replayed = 0;
      const legacyTurn = () => runMessage({ channelId: id, authorId: "U_HISTORY_MEMBER", text: "continue", threadKey: "9402.002",
        origin: "slack_foreground", preferCold: true,
        getFallbackContext: async () => { replayed++; return "[Thread context] Shared public message only.\n"; } });
      const healed = await legacyTurn();
      assert.notEqual(healed.sessionId, "legacy-private-admin-session");
      assert.equal(replayed, 1, "legacy private session gets chat-visible replay once");
      assert.equal((await legacyTurn()).sessionId, healed.sessionId);
      assert.equal(replayed, 1, "the replacement resumes normally afterward");
    }
  } finally { saveSettings({ engineLicenses: [] }); }
});

test("a pre-shared-history thread is reset by its OWN harness even when the channel default moved to one without shared history", async () => {
  // 2026-11-12: the channel default moved to Codex EU (no shared history) after shared history
  // shipped. Threads born on plain Codex kept resuming sessions whose rollouts the shared mount
  // now hid — the history-mode reset had been asked of the channel default, not of the thread.
  saveSettings({ memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true, engineEnabled: { "codex-eu": true } });
  try {
    const backend = createFakeRuntimeBackend();
    setRuntimeResolver((slug, meta, options) => {
      const target = fakeTarget(backend, slug, meta, options);
      target.container.sharedHistory = true;
      return target;
    });
    const channelId = "C_SHARED_HISTORY_EU_DEFAULT";
    const name = "shared-history-eu-default";
    const { entry, meta } = await channel(channelId, name, { engine: "codex" });
    await setUser("U_RT", { approved: true, isAdmin: true });
    const threadKey = "9401.001";
    // A Codex session minted before shared history existed: its stamp carries no history mode.
    await saveSession(entry.slug, threadKey, "pre-shared-codex-session", "codex", null, JSON.stringify({ backend: "container", scope: "admin", fingerprint: "old", image: "" }));
    // The channel default moves to Codex EU, whose sessions are never shared; the thread stays on Codex.
    await saveChannelMeta(entry.slug, { ...meta, engine: "codex-eu" });
    const first = await runMessage({ channelId, authorId: "U_RT", text: "continue the thread", threadKey, origin: "slack_foreground", preferCold: true });
    assert.equal(first.engine, "codex", "a channel default change never moves an existing thread");
    assert.notEqual(first.sessionId, "pre-shared-codex-session", "the pre-shared session is reset, not resumed from a hidden rollout");
    assert.equal(await getSessionEngine(entry.slug, threadKey), "codex");
    assert.equal((await getSessionRuntime(entry.slug, threadKey)).history, "channel-v1", "the stamp records the THREAD harness's history mode");
    const second = await runMessage({ channelId, authorId: "U_RT", text: "and again", threadKey, origin: "slack_foreground", preferCold: true });
    assert.equal(second.engine, "codex");
    assert.equal(second.sessionId, first.sessionId, "a stamped shared session is not reset a second time");
    assert.equal(backend.calls.spawn.length, 2);
  } finally {
    saveSettings({ engineEnabled: undefined });
  }
});

test("an isolated turn warms the runtime up, holds a run lease, and releases it", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const backend = createFakeRuntimeBackend();
  useBackend(backend);
  const { entry } = await channel("C_RT_LEASE", "rt-lease");

  const result = await runMessage({ channelId: "C_RT_LEASE", authorId: "U_RT", text: "hello runtime", threadKey: "9100.001", origin: "slack_foreground", preferCold: true });

  assert.match(result.content, /Stub engine reply/);
  assert.equal(backend.calls.ensureUp.length, 1, "the runtime is made ready exactly once per turn");
  assert.deepEqual(backend.calls.leases.map((l) => l.kind), ["run"]);
  assert.equal(backend.calls.leases[0].released, true, "the lease is released when the turn ends");
  assert.match(backend.calls.leases[0].id, /^run-/);
  // The lease is taken BEFORE the environment is warmed: the idle reaper must not be able to stop
  // a runtime between ensureUp and the spawn that was waiting for it.
  assert.ok(backend.calls.ensureUp[0].seq > 0);
  // The result names where it ran, for the reply footer and every delivery surface downstream.
  assert.equal(result.runtime.backend, "container");
  assert.equal(result.runtime.isolated, true);
  assert.equal(result.runtime.image, FAKE_IMAGE);
  void entry;
});

test("a container that ran out of process slots: the reply and the engine are both told it was restarted", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
  for (const engine of ["claude", "codex"]) {
    const backend = createFakeRuntimeBackend({ ensureUpResult: { reclaimed: { current: 1000, max: 1024 } } });
    useBackend(backend);
    const id = `C_RT_RECLAIM_${engine.toUpperCase()}`;
    await channel(id, `rt-reclaim-${engine}`, { engine });
    const notes = [];
    const result = await runMessage({
      channelId: id, authorId: "U_RT", text: "hello after the reclaim", threadKey: "9300.001", origin: "slack_foreground", preferCold: true,
      onEvent: (event) => { if (event?.kind === "answer_note") notes.push(event.text); },
    });
    const note = "⚠️ _This channel's container had run out of process slots (1,000 of 1,024 in use by processes earlier work left running), so it was restarted before this turn. Browser sessions, dev servers and anything else left running in it are gone._\n\n";
    assert.equal(result.engine, engine);
    assert.equal(backend.calls.ensureUp[0].reclaimProcesses, true, `${engine}: a turn is the caller that may ask for the restart`);
    assert.ok(result.content.startsWith(note), `${engine}: the answer leads with what happened`);
    assert.deepEqual(notes.filter((text) => text.includes("run out of process slots")), [note], `${engine}: announced once, for surfaces that stream the answer`);
    // The engine's own prompt carries the fact, so it does not assume its browsers still exist.
    const spawned = JSON.stringify(backend.calls.spawn.at(-1));
    assert.match(spawned, /The gateway restarted this container just before this attempt because it had run out of process slots \(1,000 of 1,024 in use\)/, `${engine}: told in its per-attempt facts`);
    const events = (await readEvents({ limit: 200 })).filter((event) => event.event === "container_process_reclaim" && event.channel === id);
    assert.equal(events.length, 1);
    assert.deepEqual({ current: events[0].current, max: events[0].max }, { current: 1000, max: 1024 });
  }
});

test("an engine death the process limit caused is named, with the kernel's numbers", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
  const backend = createFakeRuntimeBackend({ processLimit: { current: 1023, max: 1024, exhausted: true, full: false, denied: 50 } });
  useBackend(backend);
  await channel("C_RT_PROCLIMIT", "rt-proclimit");
  await assert.rejects(
    runMessage({ channelId: "C_RT_PROCLIMIT", authorId: "U_RT", text: "CLAUDE_STUB_FAIL_GENERIC", threadKey: "9301.001", origin: "slack_foreground", preferCold: true }),
    (error) => {
      assert.match(error.message, / — this channel's container ran out of process slots \(1,023 of 1,024 in use; the limit refused 50 new processes during this turn\)\.$/);
      assert.deepEqual(error.details.processLimit, { current: 1023, max: 1024, denied: 50 });
      return true;
    },
  );
  // The same failure in a container with room keeps its own words.
  const roomy = createFakeRuntimeBackend({ processLimit: { current: 40, max: 4096, exhausted: false, full: false, denied: 0 } });
  useBackend(roomy);
  await assert.rejects(
    runMessage({ channelId: "C_RT_PROCLIMIT", authorId: "U_RT", text: "CLAUDE_STUB_FAIL_GENERIC", threadKey: "9301.002", origin: "slack_foreground", preferCold: true }),
    (error) => { assert.doesNotMatch(error.message, /process slots/); assert.equal(error.details?.processLimit, undefined); return true; },
  );
});

test("a Claude turn relays the OPERATOR's login into the container — never a stale engine-home copy", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
  const backend = createFakeRuntimeBackend();
  useBackend(backend);
  await channel("C_RT_RELAYLOGIN", "rt-relay-login");

  await runMessage({ channelId: "C_RT_RELAYLOGIN", authorId: "U_RT", text: "hello", threadKey: "9100.010", origin: "slack_foreground", preferCold: true });

  const spawned = backend.calls.spawn.at(-1);
  assert.equal(spawned.cmd, "claude");
  // The whole point: the engine-home file seeded above is hard-expired, the operator's is valid,
  // and the child is handed the OPERATOR's access token rather than being left to read a dead copy.
  assert.equal(spawned.env.CLAUDE_CODE_OAUTH_TOKEN, OPERATOR_RELAY_TOKEN);
  assert.ok(!spawned.env.CLAUDE_CODE_OAUTH_TOKEN.includes("stale-engine-home"));
  // …and the child's config dir is the IMAGE's, never the daemon's synthetic engine home (which
  // is not mounted, and whose credentials copy is exactly the dead one above).
  assert.equal(spawned.env.CLAUDE_CONFIG_DIR, "/home/agent/.claude");
  assert.notEqual(spawned.env.CLAUDE_CONFIG_DIR, hostClaudeStateDir());
});

test("a runtime that cannot start ends the turn with its own error, before the engine runs", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false });
  const backend = createFakeRuntimeBackend({ ensureUpError: "no container CLI on PATH" });
  useBackend(backend);
  await channel("C_RT_DOWN", "rt-down");

  await assert.rejects(
    runMessage({ channelId: "C_RT_DOWN", authorId: "U_RT", text: "hello", threadKey: "9100.002", origin: "slack_foreground", preferCold: true }),
    /no container CLI on PATH/,
  );
  // ensureUp is AWAITED before the spawn — a runtime that never came up cannot have run anything.
  assert.equal(backend.calls.spawn.length, 0);
  // …and the lease it took on the way in is still handed back.
  assert.equal(backend.calls.leases.at(-1).released, true);
});

test("a missing engine credential fails the turn closed before anything starts, and never fails over", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: true, codexEnabled: true });
  const message = "This channel runs in a container, but no Claude token is configured.";
  const backend = createFakeRuntimeBackend({ credentialError: (target, engine) => (engine === "claude" ? message : "") });
  useBackend(backend);
  await channel("C_RT_NOCRED", "rt-nocred");

  await assert.rejects(
    runMessage({ channelId: "C_RT_NOCRED", authorId: "U_RT", text: "hello", threadKey: "9100.003", origin: "slack_foreground", preferCold: true }),
    (error) => {
      assert.match(error.message, /no Claude token is configured/);
      // A configuration problem is not an engine outage: nothing about it is replay-safe provider
      // failure, so the cross-engine failover must not treat it as one.
      assert.equal(error.details.runtimeCredential, true);
      assert.equal(error.details.providerError, undefined);
      return true;
    },
  );
  // Nothing was started, warmed, or spawned: the check runs before the runtime is even asked to.
  assert.equal(backend.calls.ensureUp.length, 0);
  assert.equal(backend.calls.spawn.length, 0);
  // The row resolveSession minted for this brand-new thread carried a "claude" stamp before
  // anything ran. It must not survive a turn that never started: otherwise the next message would
  // "continue on claude" — and fail the same way — even after the channel moved to Codex (live,
  // 2026-09-05). Deleted, not tombstoned: the thread is a first turn again.
  assert.equal(await getSession("rt-nocred", "9100.003"), null, "the minted row is dropped with the failed turn");
});

test("a thread whose first turn never started follows the channel's harness on its next message", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  const message = "This channel runs in a container, but no Claude token is configured.";
  const backend = createFakeRuntimeBackend({ credentialError: (target, engine) => (engine === "claude" ? message : "") });
  useBackend(backend);
  const { entry, meta } = await channel("C_RT_NOCRED2", "rt-nocred2");
  await assert.rejects(
    runMessage({ channelId: "C_RT_NOCRED2", authorId: "U_RT", text: "hello", threadKey: "9100.004", origin: "slack_foreground", preferCold: true }),
    /no Claude token is configured/,
  );
  assert.equal(await getSession(entry.slug, "9100.004"), null);

  // The operator moves the channel to Codex. The SAME thread now runs on Codex — no "this thread
  // started on claude" continuation, because no claude session ever existed.
  await saveChannelMeta(entry.slug, { ...meta, engine: "codex" });
  const result = await runMessage({ channelId: "C_RT_NOCRED2", authorId: "U_RT", text: "hello again", threadKey: "9100.004", origin: "slack_foreground", preferCold: true });
  assert.equal(result.engine, "codex");
  assert.equal(await getSession(entry.slug, "9100.004"), result.sessionId);
  assert.equal(await getSessionEngine(entry.slug, "9100.004"), "codex", "the thread's session belongs to the harness that actually ran");
  assert.equal(backend.calls.spawn.length, 1);
});

test("an EXISTING thread keeps its session when a later turn fails before the engine starts", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal", engineFallback: false, codexEnabled: true });
  const backend = createFakeRuntimeBackend({ credentialError: (target, engine) => (engine === "claude" && backend.deny ? "This channel runs in a container, but no Claude token is configured." : "") });
  useBackend(backend);
  const { entry } = await channel("C_RT_NOCRED3", "rt-nocred3");
  // A real first turn on Claude...
  const first = await runMessage({ channelId: "C_RT_NOCRED3", authorId: "U_RT", text: "one", threadKey: "9100.005", origin: "slack_foreground", preferCold: true });
  assert.equal(await getSession(entry.slug, "9100.005"), first.sessionId);
  assert.equal(await getSessionEngine(entry.slug, "9100.005"), "claude");
  // ...then the login disappears. The turn fails closed, and the thread's session — the engine's
  // history — is exactly as it was: only a row minted by the failed turn itself is ever dropped.
  backend.deny = true;
  await assert.rejects(
    runMessage({ channelId: "C_RT_NOCRED3", authorId: "U_RT", text: "two", threadKey: "9100.005", origin: "slack_foreground", preferCold: true }),
    /no Claude token is configured/,
  );
  assert.equal(await getSession(entry.slug, "9100.005"), first.sessionId, "an existing session survives a pre-spawn failure");
  assert.equal(await getSessionEngine(entry.slug, "9100.005"), "claude");
});

test("the per-run MCP config lands under the artifact dir; only the daemon's own turns keep run-tmp", () => {
  const backend = createFakeRuntimeBackend();
  const isolated = fakeTarget(backend, "rt-mcp", { platform: "slack" });
  assert.equal(runArtifactRoot(isolated), isolated.artifactDir);
  assert.notEqual(runArtifactRoot(isolated), runTmpDir());
  // The daemon's own probes (the updater's smoke test) pass no target, or its local one, and mount
  // nothing — they keep today's location under the gateway root.
  assert.equal(runArtifactRoot(null), runTmpDir(), "a caller with no target keeps today's location");
  assert.equal(runArtifactRoot(localRuntimeTarget(process.cwd())), runTmpDir());
});

test("the session row and the run_config event both record where the turn ran", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const backend = createFakeRuntimeBackend();
  useBackend(backend);
  const { entry } = await channel("C_RT_SESSION", "rt-session");

  await runMessage({ channelId: "C_RT_SESSION", authorId: "U_RT", text: "hello", threadKey: "9100.004", origin: "slack_foreground", preferCold: true });

  const stamp = await getSessionRuntime(entry.slug, "9100.004");
  assert.equal(stamp.backend, "container");
  assert.equal(stamp.image, FAKE_IMAGE);
  assert.equal(stamp.fingerprint, `container:${FAKE_IMAGE}`);

  const config = readEvents({ limit: 50 }).find((e) => e.event === "run_config" && e.slug === entry.slug);
  assert.equal(config.runtime, "container");
  assert.equal(config.runtimeReason, "default");
  // The compiled network policy is what the engine was TOLD, never a boundary anything applied:
  // the container is on the bridge network and no egress is policed per channel. Recorded next to
  // the mode so an operator reading the event after an incident cannot mistake `"off"` for "this
  // turn could not reach the internet".
  assert.equal(config.networkPolicy, "off");
  assert.equal(config.networkEnforced, false);
});

test("a slow cold start announces itself once; a fast one stays silent", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const fast = createFakeRuntimeBackend();
  useBackend(fast);
  await channel("C_RT_FAST", "rt-fast");
  const quiet = [];
  await runMessage({ channelId: "C_RT_FAST", authorId: "U_RT", text: "hi", threadKey: "9100.007", origin: "slack_foreground", preferCold: true, onEvent: (e) => quiet.push(e) });
  assert.equal(quiet.filter((e) => e.kind === "notice" && /Warming up/.test(e.text)).length, 0, "a warm channel must not narrate a start nobody waited for");

  const slow = createFakeRuntimeBackend({ ensureUpDelayMs: 2_400 });
  useBackend(slow);
  await channel("C_RT_SLOW", "rt-slow");
  const loud = [];
  await runMessage({ channelId: "C_RT_SLOW", authorId: "U_RT", text: "hi", threadKey: "9100.008", origin: "slack_foreground", preferCold: true, onEvent: (e) => loud.push(e) });
  const notices = loud.filter((e) => e.kind === "notice" && /Warming up/.test(e.text));
  assert.equal(notices.length, 1, "a wait the user can feel gets exactly one row");
  assert.equal(notices[0].scope, "gateway");
});

test("a thread that last ran on the host has its engine history carried in before the resume", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const ch = await channel("C_RT_CARRY", "rt-carry");
  const { entry, meta } = ch;

  // ── First message: a host row, with the engine's transcript in the daemon's own state dir.
  const { sessionId, key } = await hostThread("C_RT_CARRY", "9100.010", ch);

  // ── Second message: the channel's container. The session files must reach it BEFORE the engine
  // is asked to resume, or the turn is healed and the history is gone.
  const backend = createFakeRuntimeBackend();
  useBackend(backend);
  await runMessage({ channelId: "C_RT_CARRY", authorId: "U_RT", text: "two", threadKey: "9100.010", origin: "slack_foreground", preferCold: true });

  assert.equal(backend.calls.copyIn.length, 1, "exactly one carry, for the one thread that moved");
  assert.equal(backend.calls.copyOut.length, 0, "there is no host to carry anything OUT to");
  assert.ok(backend.calls.copyIn[0].seq < backend.calls.spawn[0].seq, "the carry happens BEFORE the resume");
  const carried = backend.calls.copyIn[0].entries;
  assert.deepEqual(carried.map((e) => e.rel), [`projects/${key}/${sessionId}.jsonl`, `projects/${key}/${sessionId}`]);
  // It really arrived in the runtime's state dir, subagent transcripts included (the fake mirrors
  // the container's /home/agent tree under the artifact dir — see fakeContainerPath).
  const ctrTarget = fakeTarget(backend, entry.slug, meta, { isAdminAuthor: true });
  const ctrProjects = path.join(fakeContainerPath(ctrTarget, ctrTarget.container.claudeConfigDir), "projects", key);
  assert.equal(readFileSync(path.join(ctrProjects, `${sessionId}.jsonl`), "utf8"), "host transcript\n");
  assert.equal(readFileSync(path.join(ctrProjects, sessionId, "sub.jsonl"), "utf8"), "subagent\n");
  // The row now names the side holding the NEWEST copy. Without this a third container turn would
  // carry the stale host copy back over everything the second turn added.
  assert.equal((await getSessionRuntime(entry.slug, "9100.010")).backend, "container");
  // The event QA grades from says the backend change did not cost the thread its history.
  // readEvents is newest-first.
  const configs = readEvents({ limit: 200 }).filter((e) => e.event === "run_config" && e.slug === entry.slug);
  assert.equal(configs[0].sessionCarried, "host→container");
  assert.equal(configs[1].sessionCarried, undefined, "a turn that carried nothing records nothing");

  // ── Third message: still the container. The row says so, so nothing is copied again — the
  // stale host copy must never be carried back over what the second turn added.
  await runMessage({ channelId: "C_RT_CARRY", authorId: "U_RT", text: "three", threadKey: "9100.010", origin: "slack_foreground", preferCold: true });
  assert.equal(backend.calls.copyIn.length, 1);
  assert.equal(backend.calls.copyOut.length, 0);
  assert.equal(readEvents({ limit: 200 }).filter((e) => e.event === "run_config" && e.slug === entry.slug)[0].sessionCarried, undefined);
});

test("a carry that fails never fails the turn — the resume falls back to the existing heal", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const ch = await channel("C_RT_CARRY_FAIL", "rt-carry-fail");
  await hostThread("C_RT_CARRY_FAIL", "9100.011", ch);

  const backend = createFakeRuntimeBackend();
  backend.copyIn = async () => {
    throw new Error("no container CLI on PATH");
  };
  useBackend(backend);
  const result = await runMessage({ channelId: "C_RT_CARRY_FAIL", authorId: "U_RT", text: "two", threadKey: "9100.011", origin: "slack_foreground", preferCold: true });

  assert.match(result.content, /Stub engine reply/, "the turn still answers");
  const config = readEvents({ limit: 200 }).filter((e) => e.event === "run_config" && e.slug === ch.entry.slug)[0];
  assert.equal(config.sessionCarried, undefined);
});

test("a slow carry announces itself before the turn's own warm-up notice is armed", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const ch = await channel("C_RT_CARRY_SLOW", "rt-carry-slow");
  await hostThread("C_RT_CARRY_SLOW", "9100.012", ch);

  const backend = createFakeRuntimeBackend();
  const realCopyIn = backend.copyIn;
  backend.copyIn = async (target, entries) => {
    // A cold container start inside the carry: seconds, with nothing else on screen yet.
    await new Promise((resolve) => setTimeout(resolve, 2_400));
    return realCopyIn(target, entries);
  };
  useBackend(backend);
  const events = [];
  await runMessage({ channelId: "C_RT_CARRY_SLOW", authorId: "U_RT", text: "two", threadKey: "9100.012", origin: "slack_foreground", preferCold: true, onEvent: (e) => events.push(e) });

  const notices = events.filter((e) => e.kind === "notice" && /Bringing this thread's history across/.test(e.text));
  assert.equal(notices.length, 1, "a wait the user can feel gets exactly one row");
  assert.equal(notices[0].scope, "gateway");
});

test("Stop signal reaches runtime preparation and prevents engine spawn", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const backend = createFakeRuntimeBackend();
  const controller = new AbortController();
  let preparing;
  const entered = new Promise((r) => { preparing = r; });
  backend.ensureUp = async (_target, { signal, lease }) => {
    assert.equal(signal, controller.signal);
    assert.ok(lease);
    preparing();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("Stopped during preparation"), { name: "AbortError" })), { once: true }));
  };
  useBackend(backend);
  await channel("C_RT_STOP_PREP", "rt-stop-prep");
  const run = runMessage({ channelId: "C_RT_STOP_PREP", authorId: "U_RT", text: "Read fixture", threadKey: "9100.099", origin: "slack_foreground", preferCold: true, signal: controller.signal });
  await entered;
  controller.abort();
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(backend.calls.spawn.length, 0);
});

test("a per-run API mode narrows tools but never changes what the channel's container mounts", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  const { operatorHomeGranted } = await import("../src/runtimes/container/lifecycle.js");
  await channel("C_RT_API_MODE", "rt-api-mode", { adminMode: true, allowBash: true });
  for (const mode of ["read", "worker", "auto", "lean", "full"]) {
    const backend = createFakeRuntimeBackend();
    const resolved = [];
    useBackend(backend, { record: resolved });
    await runMessage({
      channelId: "C_RT_API_MODE", authorId: "api", text: `api ${mode}`, threadKey: `api:mode-${mode}`,
      overrides: { mode }, untrustedPrincipal: true, origin: "api_foreground", preferCold: true,
    });
    assert.equal(resolved.length, 1, `${mode}: one runtime resolution per turn`);
    // The operator-home grant is the one mount a channel's mode decides; with the gateway switch on
    // it must follow the CHANNEL (Admin), or a single API run rebuilds the container both ways.
    assert.equal(resolved[0].adminMode, true, `${mode}: the runtime target keeps the channel's Admin posture`);
    assert.equal(operatorHomeGranted({ runtimeScope: "admin", meta: resolved[0], settings: { fullAccessHome: true } }), true, `${mode}: the mount set is unchanged`);
    assert.equal(backend.calls.spawn.length, 1);
    // The API key is an admin credential: in this Admin channel a Full run escalates exactly like an
    // admin's Slack message, and a narrowed mode does not.
    const flags = backend.calls.spawn[0].args?.join?.(" ") || JSON.stringify(backend.calls.spawn[0]);
    if (mode === "full") assert.match(flags, /--dangerously-skip-permissions/, "full: the admin API principal escalates in an Admin channel");
    else assert.doesNotMatch(flags, /--dangerously-skip-permissions/, `${mode}: a narrowed API run never escalates`);
  }
});

test("an API run escalates only as the API principal — a caller-named admin author never does", async () => {
  saveSettings({ engine: "claude", memoryReviewEvery: 0, composioMode: "personal" });
  await setUser("U_RT_NAMED_ADMIN", { name: "Named Admin", approved: true, isAdmin: true });
  await channel("C_RT_API_ESC", "rt-api-esc", { adminMode: true, allowBash: true });
  const spawned = async (authorId, threadKey) => {
    const backend = createFakeRuntimeBackend();
    useBackend(backend);
    await runMessage({ channelId: "C_RT_API_ESC", authorId, text: "api escalation", threadKey, untrustedPrincipal: true, origin: "api_foreground", preferCold: true });
    return backend.calls.spawn[0].args.join(" ");
  };
  assert.match(await spawned("api", "api:esc-principal"), /--dangerously-skip-permissions/);
  assert.doesNotMatch(await spawned("U_RT_NAMED_ADMIN", "api:esc-named"), /--dangerously-skip-permissions/,
    "an untrusted capability naming a real admin never borrows that admin's rank");
});
