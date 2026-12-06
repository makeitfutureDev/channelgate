import { readFile } from "node:fs/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";
// The run orchestrator in execution order: its pre-attempt stages, then runMessageImpl, then the
// turn shell that builds what every attempt is handed (run-attempts/turn-shell.ts).
import { orchestratorSource } from "./run-source.ts";

ensureTestEnv();
const { createScopedRunEventHandler } = await import("../src/gateway/run.js");

const source = async (relativePath) => readFile(new URL(`../${relativePath}`, import.meta.url), "utf8");

test("runMessage defaults progress report off and threads the opt-in through both engines", async () => {
  const [run, adapters, engineMcp] = await Promise.all([
    orchestratorSource(),
    source("src/engines/adapters.js"),
    source("src/gateway/run-engine-mcp.js"),
  ]);

  assert.match(run, /async function runMessageImpl\(\{[^}]*progressReport = false/);
  assert.match(run, /const mcpRuntimeInput = \{[\s\S]*?progressReport: progressReportEnabled/);
  // `target` rides alongside `engine`: mcp.js needs both to pick the gateway server entry (the
  // checkout's stdio server on the host, the in-container bridge for an isolated runtime).
  assert.match(engineMcp, /buildMcpRuntimePayload\(\{ \.\.\.identity, engine, target \}\)/);
  assert.match(run, /progressReport: progressReportEnabled,/);
  assert.ok((run.match(/progressReport: progressReportEnabled/g) || []).length >= 2);
  assert.match(adapters, /progressReport: r\.progressReport/);
  // The scoped handler is one of the turn's facts, and both attempts (the turn's own and a
  // takeover's) build their context from those facts (gateway/attempt-context.ts).
  assert.match(run, /const attemptTurnFacts = \(\) => \(\{[\s\S]*?onEvent: scopedOnEvent/);
  // ONE attempt function hands those facts to the harness (run-attempts/attempt.ts): the turn's own
  // attempt and a takeover's are the same call, and the orchestrator has no second one.
  const attempt = await source("src/gateway/run-attempts/attempt.ts");
  assert.equal((attempt.match(/validateRunContext\(buildAttemptContext\(io\.attemptTurnFacts\(\), \{/g) || []).length, 1);
  assert.match(run, /io: \{[\s\S]*?attemptTurnFacts,/);
  assert.doesNotMatch(run, /buildAttemptContext\(|\.run\(validateRunContext/);
});

test("run event boundary suppresses hidden progress reports without dropping ordinary progress", () => {
  const reportEvent = {
    kind: "report_progress",
    title: "Hidden",
    steps: [{ id: "stage", title: "Stage", status: "pending", details: "", output: "", sources: [] }],
  };
  const toolEvent = { kind: "tool_use", name: "Read" };

  for (const options of [
    { progressReport: false, clean: false },
    { progressReport: true, clean: true },
  ]) {
    const events = [];
    const onEvent = createScopedRunEventHandler((event) => events.push(event), options);
    onEvent(reportEvent);
    onEvent(toolEvent);
    assert.deepEqual(events, [toolEvent]);
    assert.equal(events[0], toolEvent);
  }
});

test("run event boundary forwards progress reports for visible non-clean runs", () => {
  const events = [];
  const reportEvent = {
    kind: "report_progress",
    title: "Visible",
    steps: [{ id: "stage", title: "Stage", status: "pending", details: "", output: "", sources: [] }],
  };
  const onEvent = createScopedRunEventHandler((event) => events.push(event), {
    progressReport: true,
    clean: false,
  });

  onEvent(reportEvent);
  assert.deepEqual(events, [reportEvent]);
});

test("live foreground Slack and restart recovery keep the progress-report launch capability", async () => {
  const [slack, activeRuns, apiRuns] = await Promise.all([
    // The Slack turn's run arguments are built in its run preparation (src/slack/turn/prepare-run.ts).
    source("src/slack/turn/prepare-run.ts"),
    source("src/slack/run-recovery.ts"),
    source("src/gateway/api-runs.js"),
  ]);

  assert.match(slack, /const runArgs = \{[\s\S]*?progressReport: true/);
  assert.match(activeRuns, /progressReport: true/);
  assert.match(apiRuns, /progressReport: Boolean\(status && client\)/);
});

test("non-visible runMessage callers rely on the false default", async () => {
  const callers = await Promise.all([
    "src/gateway/background.js",
    "src/gateway/scheduler.js",
    "src/gateway/diagnosis.js",
  ].map(source));

  for (const caller of callers) {
    assert.match(caller, /runMessage\(\{/);
    assert.doesNotMatch(caller, /progressReport\s*:/);
  }
});

test("runMessage threads one per-channel Make toolbox through Claude, Codex, and fallback", async () => {
  const [run, adapters, engineMcp, integrations] = await Promise.all([
    orchestratorSource(),
    source("src/engines/adapters.js"),
    source("src/gateway/run-engine-mcp.js"),
    source("src/gateway/run-integrations.js"),
  ]);

  // The per-channel Make toolbox is resolved in run-integrations.js — the one resolver a turn AND
  // an interactive SSH session share — and threaded into run.js's MCP input from there.
  assert.match(integrations, /makeToolboxUrl:\s*meta\.makeToolboxUrl/);
  assert.match(integrations, /makeToolboxKey:\s*meta\.makeToolboxKey/);
  assert.match(run, /makeToolboxUrl, makeToolboxKey, customMcps, composioIdentityPrefix,\s*\}(?:: [^=]+)? = await resolveRunIntegrations\(/);
  assert.match(run, /const mcpRuntimeInput = \{[\s\S]*?makeToolboxUrl, makeToolboxKey/);
  // `target` rides alongside `engine`: mcp.js needs both to pick the gateway server entry (the
  // checkout's stdio server on the host, the in-container bridge for an isolated runtime).
  assert.match(engineMcp, /buildMcpRuntimePayload\(\{ \.\.\.identity, engine, target \}\)/);
  assert.ok((run.match(/makeToolboxUrl, makeToolboxKey/g) || []).length >= 2);
  assert.match(adapters, /makeToolboxUrl: r\.makeToolboxUrl, makeToolboxKey: r\.makeToolboxKey/);
  // Custom MCP connections (gateway/custom-mcps.js) ride the same three paths: the MCP input, the
  // primary runtime bag and the fallback's, plus Codex's adapter call and the Claude allowlist.
  assert.match(integrations, /resolveCustomMcpsForRun\(/);
  assert.match(run, /const mcpRuntimeInput = \{[\s\S]*?makeToolboxKey, customMcps,/);
  assert.ok((run.match(/makeToolboxKey, customMcps/g) || []).length >= 3);
  // Custom servers are relayed on host and container targets: settings carry names, never URLs.
  assert.match(run, /customMcpServers: Object\.keys\(customMcps\)\.map\(\(name\) => \(\{ name \}\)\)/);
  assert.match(adapters, /customMcps: r\.customMcps/);
});
