import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
process.env.PATH = `${path.join(projectRoot, "test", "fixtures")}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";
process.env.PROGRESS_VIEW = "shimmer";
ensureTestEnv();
// Every Codex turn runs in a container-shaped target: the orchestrated turns resolve one through
// run.js's test seam, and the direct runner calls below are handed the same fake backend, which
// delegates the spawn to this host so the stub `codex` on PATH really runs.
const { useFakeRuntime, fakeTarget } = await import("./runtime-fake.js");
const fakeBackend = await useFakeRuntime();
const directTarget = () => fakeTarget(fakeBackend, "codex-e2e-direct", { platform: "slack", channelId: "D_CODEX_DIRECT" });

const { saveSettings } = await import("../src/config/settings.js");
saveSettings({ engine: "codex", composioMode: "personal" });
const { setUser, getChannelEntry } = await import("../src/config/store.js");
const { getSession, clearSession } = await import("../src/gateway/sessions.js");
const { processMessageEvent } = await import("../src/slack/message-pipeline.js");
const { runCodex } = await import("../src/engines/codex.js");

function fakeSlack() {
  const posted = [];
  let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    posted,
    streamed: "",
    chat: { postMessage: async (m) => { posted.push(m); return { ok: true, ts: `bot.${++seq}` }; }, update: ok, postEphemeral: ok },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Codex E2E" } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    apiCall: ok,
  };
  client.chatStream = ({ channel, thread_ts }) => {
    let streamed = "";
    return { ts: `stream.${++seq}`, append: async ({ markdown_text = "" }) => { streamed += markdown_text; client.streamed += markdown_text; }, stop: async ({ markdown_text = "" } = {}) => { posted.push({ channel, thread_ts, text: streamed + markdown_text }); return { ok: true }; } };
  };
  return client;
}

test("Codex stub covers Slack message→reply, persisted resume, and gateway MCP injection", async () => {
  await setUser("U_CODEX_E2E", { name: "Codex E2E", approved: true });
  const client = fakeSlack();
  const root = { type: "message", channel: "D_CODEX_E2E", channel_type: "im", user: "U_CODEX_E2E", text: "first Codex turn", ts: "2000.001" };
  await processMessageEvent(root, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  await processMessageEvent({ ...root, text: "second Codex turn", ts: "2000.002", thread_ts: root.ts }, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  const replies = client.posted.filter((m) => /Codex stub reply/.test(String(m.text || "")));
  assert.equal(replies.length, 2);
  assert.match(replies[0].text, /resume=no; gateway_mcp=yes/);
  assert.match(replies[1].text, /resume=yes; gateway_mcp=yes/);
  assert.equal(replies[0].thread_ts, root.ts);
  assert.equal(replies[1].thread_ts, root.ts);
});

test("Codex stub process is terminated when the run is cancelled", async () => {
  const controller = new AbortController();
  const target = directTarget();
  const pending = runCodex({ cwd: projectRoot, prompt: "CODEX_STUB_WAIT_FOR_CANCEL", sessionId: "", isNewSession: true, clean: true, timeoutMs: 10_000, signal: controller.signal, target, artifactDir: target.artifactDir });
  setTimeout(() => controller.abort(), 100).unref();
  await assert.rejects(pending, (error) => {
    assert.equal(error.name, "AbortError");
    assert.match(error.message, /stopped before it finished/i);
    assert.doesNotMatch(error.message, /exit code|code \d+/i);
    return true;
  });
});

test("stopping a first Codex turn keeps the announced native session and ends with the reply menu", async () => {
  await setUser("U_CODEX_STOP", { name: "Codex Stop", approved: true });
  const client = fakeSlack();
  const root = { type: "message", channel: "D_CODEX_STOP", channel_type: "im", user: "U_CODEX_STOP", text: "CODEX_STUB_WAIT_FOR_CANCEL", ts: "2001.001" };
  const pending = processMessageEvent(root, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  try {
    for (let i = 0; i < 200 && !client.streamed.includes("CODEX_WAITING_FOR_STOP"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(client.streamed, /CODEX_WAITING_FOR_STOP/, "the real stub announced its native thread before Stop");
    const entry = await getChannelEntry(root.channel);
    assert.equal(await getSession(entry.slug, root.ts), "codex-stub-cancel", "persist before turn completion, not only on success");
  } finally {
    await processMessageEvent({ ...root, text: "stop", ts: "2001.002", thread_ts: root.ts }, client, { botUserId: "U_BOT", teamId: "T_E2E" });
    await pending;
  }
  const stopped = client.posted.find((message) => message.text === "🛑 Stopped.");
  assert.ok(stopped, "Stop posts its card");
  // The card ends the turn with the reply menu; the resume command lives in Settings → Resume.
  const menu = stopped.blocks.find((block) => block.type === "actions");
  assert.deepEqual(menu.elements.map((button) => button.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  assert.doesNotMatch(JSON.stringify(stopped.blocks), /resume_cmd_modal/);
  const entry = await getChannelEntry(root.channel);
  assert.equal(await getSession(entry.slug, root.ts), "codex-stub-cancel", "the native session survives the stop");
  await clearSession(entry.slug, root.ts);
});

test("a late Codex session announcement cannot undo a cleared thread", async () => {
  await setUser("U_CODEX_CLEAR", { name: "Codex Clear", approved: true });
  const client = fakeSlack();
  const root = { type: "message", channel: "D_CODEX_CLEAR", channel_type: "im", user: "U_CODEX_CLEAR", text: "CODEX_STUB_WAIT_FOR_CANCEL CODEX_STUB_LATE_SESSION", ts: "2002.001" };
  const pending = processMessageEvent(root, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  try {
    for (let i = 0; i < 200 && !client.streamed.includes("CODEX_WAITING_FOR_STOP"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(client.streamed, /CODEX_WAITING_FOR_STOP/);
    const entry = await getChannelEntry(root.channel);
    await clearSession(entry.slug, root.ts);
    for (let i = 0; i < 200 && !client.streamed.includes("CODEX_LATE_SESSION_ANNOUNCED"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(client.streamed, /CODEX_LATE_SESSION_ANNOUNCED/, "the old process actually delivered a late identity");
    assert.equal(await getSession(entry.slug, root.ts), "", "the clear generation wins over a late runner notification");
  } finally {
    await processMessageEvent({ ...root, text: "stop", ts: "2002.002", thread_ts: root.ts }, client, { botUserId: "U_BOT", teamId: "T_E2E" });
    await pending;
  }
});

test("Codex generic process failures are semantic while the raw code stays structured", async () => {
  const target = directTarget();
  await assert.rejects(
    runCodex({ cwd: projectRoot, prompt: "CODEX_STUB_FAIL_GENERIC", sessionId: "", isNewSession: true, clean: true, timeoutMs: 1_000, target, artifactDir: target.artifactDir }),
    (error) => {
      assert.equal(error.message, "Codex failed because it reported a general error: stub failure detail");
      assert.equal(error.details?.exitCode, 1);
      assert.doesNotMatch(error.message, /exit code|code 1/i);
      return true;
    },
  );
});

test("the Codex runner takes the network switch as on/off and hands the process no proxy or domain list — the container is the boundary", async () => {
  const target = directTarget();
  const turn = (networkMode) => runCodex({
    cwd: projectRoot,
    prompt: `${networkMode} network turn`,
    sessionId: "",
    isNewSession: true,
    clean: true,
    writable: true,
    networkMode,
    timeoutMs: 10_000,
    target,
    artifactDir: target.artifactDir,
  });
  for (const networkMode of ["on", "off"]) {
    const result = await turn(networkMode);
    assert.match(result.content, /network_proxy=no; approved_domain=no/, `${networkMode}: nothing about egress reaches Codex's own config`);
  }
  // The host-sandbox tiers no longer exist: a caller that still names one is refused before spawn.
  await assert.rejects(turn("approved"), /Unknown Codex network mode/);
});

test("consecutive Codex message segments reach Slack as separate paragraphs", async () => {
  // Codex reports each assistant message as its own completed item, and the native Slack stream
  // shows exactly what the runner streamed — so without a boundary the reader gets
  // "…isolates conversations.ChannelGate isolates each…" in one run-on paragraph.
  const target = directTarget();
  let streamed = "";
  const result = await runCodex({
    cwd: projectRoot,
    prompt: "CODEX_STUB_TWO_SEGMENTS",
    sessionId: "",
    isNewSession: true,
    clean: true,
    timeoutMs: 10_000,
    target,
    artifactDir: target.artifactDir,
    onDelta: (text) => { streamed += text; },
  });

  assert.match(streamed, /isolates conversations\.\n\nChannelGate isolates each Slack channel/);
  // The authoritative final message (the -o file) is untouched by the boundary.
  assert.equal(result.content, "ChannelGate isolates each Slack channel in its own folder.");
});

// VO-203. A "summarize in exactly two bullets" turn posted THREE bullets on Codex: its commentary
// message streamed into the Slack reply and, the stream being the reply, stayed in it. The final
// answer now supersedes streamed commentary (answer_reset), so the thread keeps the answer alone.
test("Codex commentary is live progress only: the Slack reply keeps the final answer alone", async () => {
  await setUser("U_CODEX_COMMENTARY", { name: "Codex Commentary", approved: true });
  // A Slack double that keeps each message by ts, so a retired stream's delete is visible.
  const messages = new Map();
  let seq = 0;
  const ok = async () => ({ ok: true });
  const client = {
    chat: {
      postMessage: async (m) => { const ts = `bot.${++seq}`; messages.set(ts, { ...m, text: String(m.text || "") }); return { ok: true, ts }; },
      update: ok, postEphemeral: ok,
      delete: async ({ ts }) => { messages.delete(ts); return { ok: true }; },
    },
    users: { info: async ({ user }) => ({ user: { id: user, real_name: "Codex Commentary" } }), list: async () => ({ members: [], response_metadata: {} }) },
    conversations: { history: async () => ({ messages: [] }), replies: async () => ({ messages: [], response_metadata: {} }) },
    apiCall: ok,
    chatStream: ({ channel, thread_ts }) => {
      const ts = `stream.${++seq}`;
      let text = "";
      const streamer = {
        ts: undefined,
        append: async ({ markdown_text = "" }) => { streamer.ts = ts; text += markdown_text; messages.set(ts, { channel, thread_ts, text }); },
        stop: async ({ markdown_text = "", blocks } = {}) => { streamer.ts = ts; text += markdown_text; messages.set(ts, { channel, thread_ts, text, blocks }); return { ok: true }; },
      };
      return streamer;
    },
  };
  const root = { type: "message", channel: "D_CODEX_COMMENTARY", channel_type: "im", user: "U_CODEX_COMMENTARY", text: "CODEX_STUB_COMMENTARY_THEN_ANSWER summarize in exactly two bullets", ts: "2004.001" };
  await processMessageEvent(root, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  const texts = [...messages.values()].map((m) => m.text).filter(Boolean);
  const replies = texts.filter((text) => /First point/.test(text));
  assert.equal(replies.length, 1, `exactly one reply carries the answer: ${JSON.stringify(texts)}`);
  assert.equal((replies[0].match(/^\s*[-•]\s/gm) || []).length, 2, `the reply has exactly two bullets: ${replies[0]}`);
  assert.ok(texts.every((text) => !/I will read the note/.test(text)), `no message keeps the commentary: ${JSON.stringify(texts)}`);
});

// SLK-203. Two subagents left ONE anonymous `wait_agent` row on the card while Claude's equivalent
// turn showed a named row per child. The cause is upstream and not a parsing slip: `codex exec
// --json` (CLI 0.153.4, multi-agent v2) never puts child identity on stdout — no spawn call, no
// SubAgentActivity item, empty `receiver_thread_ids`/`agents_states` on the only `wait` item it
// sends. The children's own rollout files are where their identity lives, so the runner reads them.
test("Codex subagents each get a named card row, read from their own rollouts", async () => {
  const { mkdirSync: mkdirs, writeFileSync: writeText } = await import("node:fs");
  const stateDir = path.join(tempDir("cg-codex-subagents-"), ".codex");
  const day = path.join(stateDir, "sessions", "2026", "09", "07");
  mkdirs(day, { recursive: true });
  const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
  const seconds = (offsetMs) => Math.floor((Date.now() + offsetMs) / 1000);
  // A child rollout, verbatim in shape: `session_meta` names the child (`agent_path`,
  // `agent_nickname`) and its parent, then its own task boundary and token counts.
  const childRollout = (id, agentPath, nickname, tokens) => [
    JSON.stringify({ timestamp: iso(5), type: "session_meta", payload: {
      session_id: "codex-stub-subagents", id, parent_thread_id: "codex-stub-subagents", forked_from_id: "codex-stub-subagents",
      timestamp: iso(5), originator: "codex_exec", thread_source: "subagent", agent_path: agentPath, agent_nickname: nickname,
      source: { subagent: { thread_spawn: { parent_thread_id: "codex-stub-subagents", depth: 1, agent_path: agentPath, agent_nickname: nickname, agent_role: null } } },
    } }),
    JSON.stringify({ timestamp: iso(6), type: "turn_context", payload: { model: "gpt-5.6-codex" } }),
    JSON.stringify({ timestamp: iso(6), type: "event_msg", payload: { type: "task_started", started_at: seconds(6) } }),
    JSON.stringify({ timestamp: iso(20), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: tokens, output_tokens: 10 }, last_token_usage: { input_tokens: tokens, output_tokens: 10 } } } }),
    JSON.stringify({ timestamp: iso(30), type: "event_msg", payload: { type: "task_complete" } }),
  ].join("\n") + "\n";
  writeText(path.join(day, "rollout-2026-09-07T02-41-56-codex-stub-subagents.jsonl"), `${JSON.stringify({ timestamp: iso(0), type: "session_meta", payload: { id: "codex-stub-subagents", timestamp: iso(0) } })}\n`);
  writeText(path.join(day, "rollout-2026-09-07T02-42-18-child-sandbox.jsonl"), childRollout("child-sandbox", "/root/sandbox_reviewer", "Ohm", 4_000));
  writeText(path.join(day, "rollout-2026-09-07T02-42-23-child-connector.jsonl"), childRollout("child-connector", "/root/connector_reviewer", "Dewey", 6_000));

  const target = directTarget();
  const { createContainerState } = await import("../src/runtimes/container/state.js");
  const { execFileSync } = await import("node:child_process");
  const calls = [];
  const state = createContainerState({ exec: { async runExec(t, args, opts) {
    calls.push({ args, opts });
    return { code: 0, stdout: execFileSync(process.execPath, args.slice(2), { encoding: "utf8" }) };
  } } });
  target.runtime = { ...target.runtime, inspectUsage: state.inspectUsage };
  target.container.codexHome = stateDir;
  target.container.homeVolumeHostPath = "/proc/1/unreadable-home-volume";
  const events = [];
  const result = await runCodex({
    cwd: projectRoot,
    prompt: "CODEX_STUB_SUBAGENTS",
    sessionId: "",
    isNewSession: true,
    clean: true,
    timeoutMs: 10_000,
    target,
    artifactDir: target.artifactDir,
    codexStateDir: "/proc/1/unreadable-home-volume/.codex",
    onEvent: (event) => events.push(event),
  });
  assert.equal(result.content, "Both reviews are in.");
  assert.ok(calls.length >= 3, "live discovery and both final reducers execute through the runtime");
  assert.ok(calls.every(({ args }) => !args.join(" ").includes("/proc/1/unreadable-home-volume")), "the host HOME volume is never consulted");

  const agents = events.filter((event) => event.kind === "agent_activity");
  // Both children had already finished when the coordination item sent the runner to look, so each
  // row is closed straight from its own rollout — exactly once, with the metrics only it carries.
  const done = agents.filter((event) => event.status === "completed");
  assert.deepEqual(done.map((event) => event.name).sort(), ["connector_reviewer", "sandbox_reviewer"]);
  assert.ok(done.every((event) => event.elapsedMs > 0 && event.tokens > 0), "each child reports how long it ran and what it spent");
  // A child's row is keyed on its own thread id, so every lifecycle event lands on one row.
  assert.deepEqual([...new Set(agents.map((event) => event.id))].sort(), ["child-connector", "child-sandbox"]);
  // A closed row is never reopened: no "running" for a child after its terminal event.
  for (const id of ["child-connector", "child-sandbox"]) {
    const own = agents.filter((event) => event.id === id);
    assert.ok(own.findIndex((event) => event.status === "completed") > own.findLastIndex((event) => event.status === "running"), id);
  }
  // The coordination step stays visible as its own tool row — it is what the model actually called.
  assert.ok(events.some((event) => event.kind === "tool_use" && event.name === "wait_agent"));
  // The subagents are still billed: identity rides along with the accounting, it does not replace it.
  assert.deepEqual(result.usageAccounting.children.map((child) => child.name).sort(), ["connector_reviewer", "sandbox_reviewer"]);
});

// SLK-203 lifecycle. A child that finished while its sibling and the parent were still working kept
// its spinner until the PARENT closed: the live scan only opened rows, and every terminal row was
// emitted from the parent-close accounting. The child's own rollout already says it finished, so
// its row closes then — the sibling stays running, and nothing is closed (or billed) twice.
test("a Codex child that finishes before its sibling and the parent closes its row live", async () => {
  const { mkdirSync: mkdirs, writeFileSync: writeText, appendFileSync: appendText } = await import("node:fs");
  const base = tempDir("cg-codex-staggered-");
  const gate = path.join(base, "gate");
  const stateDir = path.join(base, ".codex");
  const day = path.join(stateDir, "sessions", "2026", "12", "03");
  mkdirs(gate, { recursive: true });
  mkdirs(day, { recursive: true });
  const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
  const seconds = (offsetMs) => Math.floor((Date.now() + offsetMs) / 1000);
  const root = "codex-stub-staggered";
  // Each child opens with the parent's copied history — including an OLDER task_complete, which
  // must never read as this child having finished — then its own task and token counts.
  const childRollout = (id, agentPath, tokens) => [
    JSON.stringify({ timestamp: iso(5), type: "session_meta", payload: {
      session_id: root, id, parent_thread_id: root, forked_from_id: root, timestamp: iso(5), originator: "codex_exec",
      thread_source: "subagent", agent_path: agentPath,
      source: { subagent: { thread_spawn: { parent_thread_id: root, depth: 1, agent_path: agentPath } } },
    } }),
    JSON.stringify({ timestamp: iso(-60_000), type: "event_msg", payload: { type: "task_started", started_at: seconds(-60_000) } }),
    JSON.stringify({ timestamp: iso(-50_000), type: "event_msg", payload: { type: "task_complete" } }),
    JSON.stringify({ timestamp: iso(6), type: "turn_context", payload: { model: "gpt-5.6-codex" } }),
    JSON.stringify({ timestamp: iso(6), type: "event_msg", payload: { type: "task_started", started_at: seconds(6) } }),
    JSON.stringify({ timestamp: iso(20), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: tokens, output_tokens: 10 }, last_token_usage: { input_tokens: tokens, output_tokens: 10 } } } }),
  ].join("\n") + "\n";
  const finish = (file) => appendText(file, `${JSON.stringify({ timestamp: iso(1_500), type: "event_msg", payload: { type: "task_complete" } })}\n`);
  const fileA = path.join(day, "rollout-2026-12-03T06-00-51-child-a.jsonl");
  const fileB = path.join(day, "rollout-2026-12-03T06-00-52-child-b.jsonl");
  writeText(path.join(day, `rollout-2026-12-03T06-00-50-${root}.jsonl`), `${JSON.stringify({ timestamp: iso(0), type: "session_meta", payload: { id: root, timestamp: iso(0) } })}\n`);
  writeText(fileA, childRollout("child-a", "/root/file_one", 4_000));
  writeText(fileB, childRollout("child-b", "/root/file_two", 6_000));

  const target = directTarget();
  const { createContainerState } = await import("../src/runtimes/container/state.js");
  const { execFileSync } = await import("node:child_process");
  const state = createContainerState({ exec: { async runExec(t, args) {
    return { code: 0, stdout: execFileSync(process.execPath, args.slice(2), { encoding: "utf8" }) };
  } } });
  target.runtime = { ...target.runtime, inspectUsage: state.inspectUsage };
  target.container.codexHome = stateDir;
  const previousPoll = process.env.CG_CODEX_CHILD_POLL_MS;
  process.env.CG_CODEX_CHILD_POLL_MS = "50";
  const events = [];
  let parentClosed = false;
  const until = async (label, predicate, ms = 8_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const agentEvents = (id, status) => events.filter((event) => event.kind === "agent_activity" && event.id === id && (!status || event.status === status));
  const run = runCodex({
    cwd: projectRoot,
    prompt: `CODEX_STUB_STAGGERED_CHILDREN gate=${gate}`,
    sessionId: "",
    isNewSession: true,
    clean: true,
    timeoutMs: 20_000,
    target,
    artifactDir: target.artifactDir,
    onEvent: (event) => events.push(event),
  }).finally(() => { parentClosed = true; });
  try {
    await until("both children running", () => agentEvents("child-a", "running").length && agentEvents("child-b", "running").length);
    assert.equal(agentEvents("child-a", "completed").length + agentEvents("child-b", "completed").length, 0, "copied parent history never closes a child");

    finish(fileB);
    await until("child-b's own completion while the parent is live", () => agentEvents("child-b", "completed").length > 0 || parentClosed, 5_000);
    assert.equal(parentClosed, false, "the parent turn is still running");
    const [closedB] = agentEvents("child-b", "completed");
    assert.ok(closedB, "child-b's row closes before the parent does");
    assert.equal(closedB.name, "file_two");
    assert.ok(closedB.elapsedMs > 0 && closedB.tokens === 6_010, "the live close carries the child's own duration and tokens");
    assert.equal(agentEvents("child-a", "completed").length, 0, "the sibling still running keeps its spinner");

    finish(fileA);
    writeText(path.join(gate, "release"), "");
    const result = await run;
    assert.equal(result.content, "Both reviews are in.");
    // Each row: opened once, closed once, on its stable thread id — the close pass did not repeat child-b.
    for (const id of ["child-a", "child-b"]) {
      assert.equal(agentEvents(id, "running").length, 1, `${id} opened once`);
      assert.equal(agentEvents(id, "completed").length, 1, `${id} closed once`);
    }
    // Billing is untouched by the live close: each child is accounted exactly once, at parent close.
    const billed = result.usageAccounting.children.map((child) => [child.sessionId, child.usage.total_tokens]).sort();
    assert.deepEqual(billed, [["child-a", 4_010], ["child-b", 6_010]]);
  } finally {
    writeText(path.join(gate, "release"), "");
    await run.catch(() => {});
    if (previousPoll === undefined) delete process.env.CG_CODEX_CHILD_POLL_MS;
    else process.env.CG_CODEX_CHILD_POLL_MS = previousPoll;
  }
});

// Review of the SLK-203 fix: a child closed live can be handed more work. Its row must reopen when its
// own rollout starts a new task, and close again with the NEW metrics — never stay "completed" with the
// first numbers while it works, and never be left running by the parent-close pass.
test("a Codex child closed live reopens when it gets more work and closes again with its new metrics", async () => {
  const { mkdirSync: mkdirs, writeFileSync: writeText, appendFileSync: appendText } = await import("node:fs");
  const base = tempDir("cg-codex-reused-");
  const gate = path.join(base, "gate");
  const stateDir = path.join(base, ".codex");
  const day = path.join(stateDir, "sessions", "2026", "12", "03");
  mkdirs(gate, { recursive: true });
  mkdirs(day, { recursive: true });
  const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();
  const seconds = (offsetMs) => Math.floor((Date.now() + offsetMs) / 1000);
  const root = "codex-stub-staggered";
  const line = (payload, offsetMs) => `${JSON.stringify({ timestamp: iso(offsetMs), type: "event_msg", payload })}\n`;
  const tokens = (input) => line({ type: "token_count", info: { total_token_usage: { input_tokens: input, output_tokens: 10 }, last_token_usage: { input_tokens: input, output_tokens: 10 } } }, 20);
  const fileB = path.join(day, "rollout-2026-12-03T06-00-52-child-b.jsonl");
  writeText(path.join(day, `rollout-2026-12-03T06-00-50-${root}.jsonl`), `${JSON.stringify({ timestamp: iso(0), type: "session_meta", payload: { id: root, timestamp: iso(0) } })}\n`);
  writeText(fileB, [
    JSON.stringify({ timestamp: iso(5), type: "session_meta", payload: {
      session_id: root, id: "child-b", parent_thread_id: root, forked_from_id: root, timestamp: iso(5), originator: "codex_exec",
      thread_source: "subagent", agent_path: "/root/file_two",
      source: { subagent: { thread_spawn: { parent_thread_id: root, depth: 1, agent_path: "/root/file_two" } } },
    } }),
    JSON.stringify({ timestamp: iso(6), type: "turn_context", payload: { model: "gpt-5.6-codex" } }),
  ].join("\n") + "\n" + line({ type: "task_started", started_at: seconds(6) }, 6) + tokens(6_000));

  const target = directTarget();
  const { createContainerState } = await import("../src/runtimes/container/state.js");
  const { execFileSync } = await import("node:child_process");
  const state = createContainerState({ exec: { async runExec(t, args) {
    return { code: 0, stdout: execFileSync(process.execPath, args.slice(2), { encoding: "utf8" }) };
  } } });
  target.runtime = { ...target.runtime, inspectUsage: state.inspectUsage };
  target.container.codexHome = stateDir;
  const previousPoll = process.env.CG_CODEX_CHILD_POLL_MS;
  process.env.CG_CODEX_CHILD_POLL_MS = "50";
  const events = [];
  let parentClosed = false;
  const until = async (label, predicate, ms = 8_000) => {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const own = () => events.filter((event) => event.kind === "agent_activity" && event.id === "child-b");
  const run = runCodex({
    cwd: projectRoot,
    prompt: `CODEX_STUB_STAGGERED_CHILDREN gate=${gate}`,
    sessionId: "",
    isNewSession: true,
    clean: true,
    timeoutMs: 20_000,
    target,
    artifactDir: target.artifactDir,
    onEvent: (event) => events.push(event),
  }).finally(() => { parentClosed = true; });
  try {
    await until("child-b running", () => own().some((event) => event.status === "running"));
    appendText(fileB, line({ type: "task_complete" }, 1_500));
    await until("first live close", () => own().some((event) => event.status === "completed"));
    assert.equal(own().find((event) => event.status === "completed").tokens, 6_010);

    // The parent hands child-b more work and waits again (one more anonymous `wait` on stdout).
    appendText(fileB, line({ type: "task_started", started_at: seconds(2_000) }, 2_000) + tokens(9_000));
    writeText(path.join(gate, "ping"), "");
    await until("row reopened", () => own().at(-1)?.status === "running");
    assert.equal(parentClosed, false, "the parent turn is still running");

    appendText(fileB, line({ type: "task_complete" }, 3_000));
    await until("second live close", () => own().filter((event) => event.status === "completed").length === 2);
    assert.equal(own().at(-1).tokens, 9_010, "the second close carries the child's new total");

    writeText(path.join(gate, "release"), "");
    const result = await run;
    // The close pass agreed with the last live close, so it did not repeat it; the row ends completed.
    assert.equal(own().filter((event) => event.status === "completed").length, 2);
    assert.equal(own().at(-1).status, "completed");
    assert.deepEqual(result.usageAccounting.children.map((child) => [child.sessionId, child.usage.total_tokens]), [["child-b", 9_010]]);
  } finally {
    writeText(path.join(gate, "release"), "");
    await run.catch(() => {});
    if (previousPoll === undefined) delete process.env.CG_CODEX_CHILD_POLL_MS;
    else process.env.CG_CODEX_CHILD_POLL_MS = previousPoll;
  }
});

test("Codex refuses an unreadable resume baseline before spawn and releases its session lock", async () => {
  const target = directTarget();
  let snapshots = 0;
  target.runtime = { ...target.runtime, async inspectUsage() { snapshots++; throw new Error("runtime usage inspection failed"); } };
  const spawns = fakeBackend.calls.spawn.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(runCodex({ cwd: projectRoot, prompt: "resume", sessionId: "unreadable-baseline", isNewSession: false, clean: true, target, artifactDir: target.artifactDir }), /usage inspection failed/);
  }
  assert.equal(snapshots, 2, "a failed baseline releases the lock so retry can proceed");
  assert.equal(fakeBackend.calls.spawn.length, spawns, "never charge a cumulative counter as a new turn");
});

test("Codex keeps the answer but visibly marks failed final child accounting", async () => {
  const target = directTarget();
  target.runtime = { ...target.runtime, async inspectUsage() { throw new Error("private runtime diagnostic"); } };
  const events = [];
  const result = await runCodex({ cwd: projectRoot, prompt: "CODEX_STUB_SUBAGENTS", sessionId: "", isNewSession: true, clean: true, target, artifactDir: target.artifactDir, onEvent: (e) => events.push(e) });
  assert.equal(result.content, "Both reviews are in.");
  const notes = events.filter((e) => e.kind === "engine_note" && /accounting may be incomplete/.test(e.text));
  assert.equal(notes.length, 1, "live/root/child failures announce once");
  assert.ok(!JSON.stringify(events).includes("private runtime diagnostic"));
});

test("a failed Codex turn still ends with the reply menu under its error", async () => {
  await setUser("U_CODEX_FAIL", { name: "Codex Fail", approved: true });
  const client = fakeSlack();
  const root = { type: "message", channel: "D_CODEX_FAIL", channel_type: "im", user: "U_CODEX_FAIL", text: "CODEX_STUB_FAIL_GENERIC", ts: "2003.001" };
  await processMessageEvent(root, client, { botUserId: "U_BOT", teamId: "T_E2E" });
  const last = client.posted.at(-1);
  assert.equal(last.thread_ts, root.ts);
  const menu = (last.blocks || []).find((block) => block.type === "actions");
  assert.ok(menu, `the error ends with the menu: ${JSON.stringify(client.posted)}`);
  assert.deepEqual(menu.elements.map((button) => button.text.text), ["📂 Files", "🔑 Variables", "⚙️ Settings", "📊 Dashboard"]);
  for (const button of menu.elements) assert.equal(JSON.parse(button.value).u, "U_CODEX_FAIL");
  assert.equal(last.blocks[0].type, "section");
  assert.equal(last.blocks[0].text.text, last.text, "the error text itself is still delivered");
});
