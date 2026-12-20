// Characterization of what a turn does AFTER its pre-attempt stages: the attempt loop of the run
// orchestrator (src/gateway/run.js and src/gateway/run-attempts/).
//
// test/run-attempt-context.test.ts pins the context one attempt hands its harness, and
// test/run-pre-attempt-refusals.test.ts what a turn that never starts returns. This one pins the
// paths between them: which attempts a turn makes and in what order when its license cannot
// answer (retry in place, the next license of the selection, the other harness, a card that asks,
// its own error), what each attempt was handed, what the thread was told on the way, what was
// written to the audit log, and the result or the error the caller receives.
//
// The prompt digest covers the preambles' own wording, so a reworded preamble changes every
// digest and nothing else: re-record, and check that the diff is digests only.
//
// It drives the REAL orchestrator against the stub CLIs. The recording was made BEFORE the attempt
// loop was split into src/gateway/run-attempts/, so a difference here is a behaviour change of
// that split. Its takeover rows were re-recorded once since, deliberately, when a takeover became
// an attempt like the turn's own (test/run-takeover-parity.test.ts states those rules by name).
// Compared per scenario, in order:
//   - attempts: the facts that differ between a turn's own attempt and a takeover (license,
//     session, model, effort, warm or cold, session key, fork source, credential, MCP payload),
//     with per-run values as numbered placeholders so "the takeover reused the first attempt's
//     capability" shows as a changed number, and the prompt as a digest plus the parts it has;
//   - events: everything the turn reported through `onEvent`, and what it resolved its runtime to;
//   - audit: the rows the turn wrote to the events table;
//   - outcome: the result object, or the thrown error with its details.
//
// The rows after "fork turn at its limit" were added before run.js's attempt loop was split further
// (the run-pipeline slices), recorded against the unchanged orchestrator: a Codex capacity
// continuation in the same session (on another catalog model, or on a pinned one), a refused fork
// that continues fresh, an empty resume healed on a fresh session and an empty `/compact`, a clean
// turn with no reply and an aborted one, a pool license answering for a license with no sign-in
// in its container (and the configuration error without a pool), the reroute while an
// authentication cooldown is active, a stop while the turn waits for a run slot, and a skill's
// preferred model continuing the same session. The stubs cannot call `use_skill`, so that row asks
// the daemon service the tool calls (skill-runtime.js `requestSkillSwap`) while the stub holds the
// turn open, and records the usage row banked for the abandoned attempt. The streaming redactor's
// reset at the swap needs a hidden channel secret and a streamed answer, and stays pinned by
// test/skill-runtime.test.js ("skill swap delivers only the replacement answer (redacted)").
//
// A deliberate change is recorded with
//   UPDATE_FAILOVER_PATHS=1 node scripts/run-tests.mjs test/run-failover-paths.test.ts
// and the diff of test/fixtures/run-failover-paths.json is reviewed like code.
import path from "node:path";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

type Captured = Record<string, any>;
const captured: Captured[] = [];
(globalThis as any).__cgFailoverContexts = captured;

// Same capture seam as test/run-attempt-context.test.ts: every attempt's context passes the
// contract check on its way to `adapter.run`, whichever module builds it.
const VALIDATE = "export function validateRunContext(context) {";
let patched = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/engines/contract.js")) return result;
    const source = String(result.source);
    if (!source.includes(VALIDATE)) throw new Error("validateRunContext moved: update the capture seam of this test");
    patched = true;
    return { ...result, source: source.replace(VALIDATE, `${VALIDATE}\n  globalThis.__cgFailoverContexts?.push(context);`) };
  },
});

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
const goldenFile = path.join(fixtureBin, "run-failover-paths.json");
ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";
process.env.CG_TRANSIENT_RETRY_DELAY_MS = "20";
delete process.env.CG_TRANSIENT_RETRY_ATTEMPTS;

// Four endings the shared stubs do not play, in front of the Claude stub: a stored session the CLI
// no longer has (only a resume fails, so the healed fresh attempt answers), a resume that comes
// back empty with zero tokens (only a resume, so the healed fresh attempt answers), a clean ending
// after a tool call with no reply written, and a process that is killed outright.
const wrapBin = path.join(process.env.TMPDIR || fixtureBin, "failover-paths-bin");
mkdirSync(wrapBin, { recursive: true });
writeFileSync(path.join(wrapBin, "claude"), `#!/bin/sh
case "$*" in *WRAP_SESSION_GONE*)
  for arg in "$@"; do
    if [ "$arg" = "-r" ]; then echo "No conversation found with session ID: 00000000-0000-0000-0000-000000000000" >&2; exit 1; fi
  done ;;
esac
case "$*" in *WRAP_EMPTY_RESUME*)
  for arg in "$@"; do
    if [ "$arg" = "-r" ]; then printf '%s\\n' '{"type":"result","subtype":"success","result":"","session_id":"stub-session","usage":{"input_tokens":0,"output_tokens":0}}'; exit 0; fi
  done ;;
esac
case "$*" in *WRAP_NO_REPLY*)
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_chart","name":"Bash","input":{}}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\\n' '{"type":"result","subtype":"success","result":"","session_id":"stub-session","usage":{"input_tokens":900,"output_tokens":120},"total_cost_usd":0.02}'
  exit 0 ;;
esac
case "$*" in *WRAP_KILLED*) kill -KILL $$ ;; esac
exec "${fixtureBin}/claude" "$@"
`);
chmodSync(path.join(wrapBin, "claude"), 0o755);
// Two endings in front of the Codex stub: a stored thread the CLI can no longer page through (only
// a resume fails, with the CLI's own `thread/resume failed: list_turns …` line, so the healed fresh
// attempt answers), and a turn that comes back EMPTY (thread started, zero tokens, no answer file),
// the shape a takeover can end with.
writeFileSync(path.join(wrapBin, "codex"), `#!/bin/sh
case "$*" in *WRAP_CODEX_LIST_TURNS*)
  for arg in "$@"; do
    if [ "$arg" = "resume" ]; then echo "Error: thread/resume failed: list_turns is not supported yet (code -32600)" >&2; exit 1; fi
  done ;;
esac
case "$*" in *WRAP_CODEX_EMPTY*)
  printf '%s\\n' '{"type":"thread.started","thread_id":"codex-stub-empty-session"}'
  printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":0,"output_tokens":0}}'
  exit 0 ;;
esac
exec "${fixtureBin}/codex" "$@"
`);
chmodSync(path.join(wrapBin, "codex"), 0o755);
process.env.PATH = `${wrapBin}${path.delimiter}${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;

const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver, acquireRunSlot, resetRunSlots } = await import("../src/gateway/run.js");
const { setThreadEngine, setThreadModel } = await import("../src/gateway/thread-engine.js");
const { getSession } = await import("../src/gateway/sessions.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { getDb } = await import("../src/db/index.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { applyMemoryOperations } = await import("../src/gateway/channel-memory.js");
const { getRunConcurrency } = await import("../src/config/settings.js");
const { modelsForEngine } = await import("../src/engines/registry.js");
const { putSkillRevision } = await import("../src/gateway/skills/catalog.js");
const { hasSkillSwapHandler, requestSkillSwap, skillSwapKey } = await import("../src/gateway/skill-runtime.js");
const { readUsage } = await import("../src/gateway/usage.js");

const backend = createFakeRuntimeBackend();
// The same backend, except that the channel's own license has no sign-in in the container: the
// backend refuses every license but an added one (`<kind>-lic-<id>`), the way a container whose
// HOME holds no login for the channel's license answers.
// runtime-fake.js is unchecked JavaScript: its option types are inferred from `null` defaults.
const noSignInBackend = (createFakeRuntimeBackend as (options: Record<string, unknown>) => ReturnType<typeof createFakeRuntimeBackend>)({
  credentialError: (_target: unknown, engine: string) => (String(engine).includes("-lic-") ? "" : "This channel's container has no sign-in for its license (fixture)."),
});
let activeBackend = backend;
// run.js is unchecked JavaScript: its test seam's parameter is inferred from a `null` default.
(setRuntimeResolver as (resolver: ((slug: string, meta: any, options: any) => unknown) | null) => void)((slug, meta, options) => fakeTarget(activeBackend, slug, meta, options));

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for the live turn");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// The model a Codex capacity continuation moves to is the first OTHER model of the shipped Codex
// catalog: recorded under a stable name, so a catalog update does not rewrite this golden.
const CAPACITY_MODEL = "gpt-6-sol";
const catalogAlternative = modelsForEngine("codex").map((entry: { value?: unknown }) => String(entry.value || ""))
  .find((value: string) => value && value !== "codex" && value !== CAPACITY_MODEL) || "";

// ── Shapes ───────────────────────────────────────────────────────────────────────────────────
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LICENSE_ID = /\b(codex|claude)-lic-[0-9a-f]{8}\b/g;
// A moment: epoch milliseconds, epoch seconds, or an ISO timestamp.
const MOMENT = /\b1\d{12}\b|\b1\d{9}\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
const LONG_TEXT = 400;
// Measured, not decided: a duration or a clock reading differs between two runs of one path.
const MEASURED = /^(durationMs|durationApiMs|ts|startedAt|endedAt|finishedAt|elapsedMs|waitedMs|ttftMs)$/;

// `aliases`: literal values recorded under a stable name (a scenario's catalog-derived model).
function shaper(aliases: Record<string, string> = {}) {
  const ids = new Map<unknown, string>();
  const named = (kind: string, value: unknown) => {
    if (!ids.has(value)) ids.set(value, `<${kind}#${[...ids.values()].filter((id) => id.startsWith(`<${kind}#`)).length + 1}>`);
    return ids.get(value) as string;
  };
  const roots = [process.env.CHANNELGATE_DIR, process.env.CG_WORKSPACE_DIR, process.env.HOME, process.env.TMPDIR]
    .filter((dir): dir is string => Boolean(dir)).sort((a, b) => b.length - a.length);
  const literals = Object.entries(aliases).filter(([literal]) => literal).sort((a, b) => b[0].length - a[0].length);
  const alias = (value: unknown) => (typeof value === "string" && Object.hasOwn(aliases, value) && value ? aliases[value] : value);
  const plain = (value: string) => {
    let out = value;
    for (const root of roots) out = out.split(root).join("<scratch>");
    for (const [literal, name] of literals) out = out.split(literal).join(name);
    return out.replace(LICENSE_ID, (id) => named("license", id)).replace(UUID, (id) => named("uuid", id.toLowerCase())).replace(MOMENT, "<time>");
  };
  const text = (value: string) => (value.length > LONG_TEXT || /^[A-Za-z0-9_\-.=+/]{40,}$/.test(value) ? named("text", value) : plain(value));
  const shape = (value: any, key = "", seen = new Set<unknown>()): unknown => {
    if (MEASURED.test(key)) return "<measured>";
    if (typeof value === "function") return named("function", value);
    if (typeof value === "string") return text(value);
    if (value === undefined) return "<undefined>";
    if (value === null || typeof value !== "object") return value;
    if (value instanceof AbortSignal) return named("signal", value);
    if (key === "target") return { is: named("target", value), backend: value.backend, engine: text(String(value.meta?.engine ?? "<undefined>")) };
    if (seen.has(value)) return named("cycle", value);
    seen.add(value);
    const out = Array.isArray(value)
      ? value.map((item) => shape(item, key, seen))
      : Object.fromEntries(Object.keys(value).sort().map((name) => [text(name), shape(value[name], name, seen)]));
    seen.delete(value);
    return out;
  };
  return { shape, plain, named, alias };
}

// The parts a prompt is assembled from, by what only that part says. The words themselves are
// pinned by the digest (of the prompt with per-run values replaced).
const PROMPT_PARTS: Record<string, RegExp> = {
  memoryCatalog: /\[Channel memory catalog/,
  transcript: /Conversation context/,
  sessionLost: /previous session for this thread was lost/,
  takeover: /The previous engine \(.*\) could not finish this turn/,
  forkHistory: /Fork history copy/,
  capacityContinuation: /stopped because its selected model was at capacity/,
  skillSwapContinuation: /the model the skill in use prefers/,
  instructionsRefresh: /\[Gateway instructions changed for THIS conversation\]/,
};

function attemptFacts(context: Captured, turn: Turn, shapes: ReturnType<typeof shaper>) {
  const r = context.runtime;
  const prompt = shapes.plain(String(context.prompt));
  return {
    engine: shapes.plain(String(context.target.meta?.engine ?? "<undefined>")),
    backend: context.target.backend,
    target: shapes.named("target", context.target),
    session: shapes.shape(context.session),
    policy: shapes.named("policy", context.policy),
    model: shapes.alias(r.model), effort: r.effort, preferCold: r.preferCold, keepAliveMs: r.keepAliveMs,
    poolKey: shapes.plain(r.poolKey),
    forkSourceSessionId: "forkSourceSessionId" in r ? shapes.shape(r.forkSourceSessionId) : "<no such key>",
    claudeOauthToken: shapes.shape(context.claudeOauthToken), claudeTokenFingerprint: shapes.shape(r.claudeTokenFingerprint),
    mcpConfigFile: shapes.shape(r.mcpConfigFile), mcpConfigJson: shapes.shape(r.mcpConfigJson),
    mcpConfigFingerprint: shapes.shape(r.mcpConfigFingerprint), gatewayCapability: shapes.shape(r.gatewayCapability),
    onSessionResolved: shapes.shape(r.onSessionResolved),
    prompt: {
      digest: createHash("sha256").update(prompt).digest("hex").slice(0, 16),
      parts: Object.keys(PROMPT_PARTS).filter((name) => PROMPT_PARTS[name].test(prompt)),
      endsWithRequest: prompt.endsWith(turn.text),
    },
  };
}

// ── The matrix ───────────────────────────────────────────────────────────────────────────────
type Turn = {
  text: string;
  threadKey?: string;
  fallbackPolicy?: "ask" | "auto";
  forkSourceSessionId?: string;
  overrides?: Record<string, unknown>;
  /** Pin this model for the thread, by hand, before the turn. */
  pinModel?: string;
  /** Record every `onForkSessionResolved` call the fork's caller gets. */
  forkSignal?: boolean;
  /** While the stub holds the turn open (CLAUDE_STUB_WAIT_FOR_GO), ask for this skill's model the
   * way the `use_skill` tool does (the daemon service it calls), then let the stub answer. */
  skillSwap?: string;
};
type Scenario = {
  name: string;
  engine: "claude" | "codex";
  /** A second Codex license in the selection's pool. */
  pool?: boolean;
  fallback?: boolean;
  /** Pin the harness for the thread, by hand. */
  pin?: boolean;
  settings?: Record<string, unknown>;
  /** More channel settings. */
  meta?: Record<string, unknown>;
  /** The channel's own license has no sign-in in its container (the backend's credentialError). */
  noSignIn?: boolean;
  /** Other work holds every run slot; each turn is stopped while it waits for one. */
  slotsHeld?: boolean;
  /** A catalog skill that prefers this model. */
  skillModel?: string;
  /** Record the usage ledger rows the scenario banked. */
  usage?: boolean;
  /** Files written into the channel's work folder (the stub's state) before the first turn. */
  files?: Record<string, string>;
  /** Named expectations, asserted on the played scenario besides the recorded comparison. */
  check?: (played: Played) => void;
  turns: Turn[];
};
type Played = { turns: Record<string, any>[]; audit: { event: string; data: unknown }[]; usage?: unknown[] };

// The facts EMPTY-RESULT-02 needs of a takeover that came back empty: the turn's own license ran
// first, the other harness took over on a fresh session it was told about, and the result names
// the harness that answered (`engine`) and the one the turn started on (`fallbackFrom`).
const emptyTakeover = (from: string, to: string) => (played: Played) => {
  const [turn] = played.turns;
  assert.deepEqual(turn.attempts.map((attempt: Record<string, any>) => attempt.engine), [from, to], "the turn's own license, then the other harness");
  assert.ok(turn.attempts[1].prompt.parts.includes("takeover"), "the taker is told whose turn it continues");
  const result = turn.outcome.result;
  assert.ok(result, `the attempt loop returns the taker's result: ${JSON.stringify(turn.outcome)}`);
  assert.equal(result.engine, to, "the result names the harness that answered");
  assert.equal(result.fallbackFrom, from);
  assert.equal(result.fellBack, true);
  assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens], [0, 0], "the taker spent nothing");
};
// The turn starts on the harness named, fails replay-safe before any tool, and the other one comes back empty.
const EMPTY_TAKEOVER_PROMPT = { claude: "CLAUDE_STUB_AUTH_FAIL_SAFE WRAP_CODEX_EMPTY", codex: "CODEX_STUB_LIMIT_FAIL_SAFE CLAUDE_STUB_EMPTY_RESULT" };
const T1 = "7801.010";
// The Codex stub counts its capacity refusals in its folder; a counter that starts at zero keeps a
// "no such file" line of the stub's own shell (and its line number) out of the recorded events.
const CAPACITY_COUNTER = { ".cg-stub-capacity-work": "0\n" };
const SCENARIOS: Scenario[] = [
  { name: "claude answers", engine: "claude", turns: [{ text: "say hello" }] },
  { name: "claude sign-in fails before any tool, codex takes over", engine: "claude", turns: [{ text: "CLAUDE_STUB_AUTH_FAIL_SAFE" }] },
  { name: "claude at its limit, codex takes over, and the next thread goes straight to codex", engine: "claude",
    turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" }, { text: "say hello", threadKey: "7801.020" }] },
  { name: "the takeover keeps its own session across turns of one thread", engine: "claude",
    turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" }, { text: "CLAUDE_STUB_LIMIT_FAIL_SAFE again" }] },
  { name: "codex license at its limit, the next license of the pool answers", engine: "codex", pool: true, turns: [{ text: "CODEX_STUB_LIMIT_DEFAULT_LICENSE" }] },
  { name: "every codex license at its limit, claude takes over", engine: "codex", pool: true, turns: [{ text: "CODEX_STUB_LIMIT_ALL_LICENSES" }] },
  { name: "every codex license at its limit, harness switch off", engine: "codex", pool: true, fallback: false, turns: [{ text: "CODEX_STUB_LIMIT_ALL_LICENSES" }] },
  { name: "pinned thread keeps its own limit error", engine: "claude", pin: true, turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" }] },
  { name: "pinned thread keeps a limit that arrived as the answer", engine: "claude", pin: true, turns: [{ text: "CLAUDE_STUB_LIMIT_ANSWER" }] },
  { name: "pinned thread with a pool moves to the next license", engine: "codex", pool: true, pin: true, turns: [{ text: "CODEX_STUB_LIMIT_DEFAULT_LICENSE" }] },
  { name: "ask policy hands a limit back as a choice", engine: "claude", turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE", fallbackPolicy: "ask" }] },
  { name: "ask policy hands a limit answer back as a choice", engine: "claude", turns: [{ text: "CLAUDE_STUB_LIMIT_ANSWER", fallbackPolicy: "ask" }] },
  { name: "ask policy walks the pool first, then asks", engine: "codex", pool: true, turns: [{ text: "CODEX_STUB_LIMIT_ALL_LICENSES", fallbackPolicy: "ask" }] },
  { name: "a limit that arrived as the answer, codex takes over", engine: "claude", turns: [{ text: "CLAUDE_STUB_LIMIT_ANSWER" }] },
  { name: "both harnesses at their limit, watched thread", engine: "claude", turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE CODEX_STUB_LIMIT_FAIL_SAFE", fallbackPolicy: "auto" }] },
  { name: "both harnesses at their limit, unattended", engine: "claude", turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE CODEX_STUB_LIMIT_FAIL_SAFE" }] },
  { name: "harness switch off keeps the limit error", engine: "claude", fallback: false, turns: [{ text: "CLAUDE_STUB_LIMIT_FAIL_SAFE" }] },
  { name: "transient provider failure retried in place", engine: "claude", turns: [{ text: "CLAUDE_STUB_TRANSIENT_TWICE" }] },
  { name: "transient provider failure outlives its retries, codex takes over", engine: "claude", turns: [{ text: "CLAUDE_STUB_TRANSIENT_ALWAYS" }] },
  { name: "rejected model retried on the gateway default", engine: "claude", settings: { defaultClaudeModel: "sonnet" }, turns: [{ text: "CLAUDE_STUB_REJECT_MODEL" }] },
  { name: "stored session gone, healed on a fresh one", engine: "claude", turns: [{ text: "say hello" }, { text: "WRAP_SESSION_GONE and continue" }] },
  { name: "process exits with a generic failure", engine: "claude", turns: [{ text: "CLAUDE_STUB_FAIL_GENERIC" }] },
  { name: "process killed", engine: "claude", turns: [{ text: "WRAP_KILLED" }] },
  { name: "fork turn at its limit, codex takes over", engine: "claude", turns: [{ text: "say hello" }, { text: "CLAUDE_STUB_LIMIT_FAIL_SAFE", threadKey: "7801.030", forkSourceSessionId: "<first>" }] },
  // Recorded before run.js's attempt loop was split further (the run-pipeline slices): the paths
  // the rows above do not reach.
  { name: "codex at capacity after a tool, the same session continues on another catalog model", engine: "codex", settings: { defaultCodexModel: CAPACITY_MODEL },
    files: CAPACITY_COUNTER, turns: [{ text: "CODEX_STUB_CAPACITY_AFTER_TOOL" }] },
  { name: "codex at capacity after a tool, a pinned model continues on the pinned model", engine: "codex",
    files: CAPACITY_COUNTER, turns: [{ text: "CODEX_STUB_CAPACITY_AFTER_TOOL", pinModel: CAPACITY_MODEL }] },
  { name: "codex refuses to fork before any tool, the fork continues fresh from the history copy", engine: "codex",
    turns: [{ text: "say hello" }, { text: "CODEX_STUB_FORK_UNAVAILABLE", threadKey: "7801.030", forkSourceSessionId: "<first>", forkSignal: true }] },
  { name: "a resume that comes back empty is healed on a fresh session", engine: "claude", turns: [{ text: "say hello" }, { text: "WRAP_EMPTY_RESUME and continue" }] },
  { name: "a compaction that comes back empty keeps the session and fails", engine: "claude", turns: [{ text: "say hello" }, { text: "/compact WRAP_EMPTY_RESUME" }] },
  { name: "a tool ran and the turn ended cleanly without a reply", engine: "claude", turns: [{ text: "WRAP_NO_REPLY" }] },
  { name: "a tool ran and the harness aborted the turn without a reply", engine: "claude", turns: [{ text: "CLAUDE_STUB_ANSWERLESS" }] },
  { name: "the first license of the pool has no sign-in, the next license answers", engine: "codex", pool: true, noSignIn: true, turns: [{ text: "say hello" }] },
  { name: "a license with no sign-in and no pool ends the turn with its configuration error", engine: "codex", noSignIn: true, turns: [{ text: "say hello" }] },
  { name: "claude sign-in failed, the next thread goes straight to codex during the cooldown", engine: "claude",
    turns: [{ text: "CLAUDE_STUB_AUTH_FAIL_SAFE" }, { text: "say hello", threadKey: "7801.040" }] },
  { name: "a turn stopped while it waits for a run slot", engine: "claude", slotsHeld: true, turns: [{ text: "say hello" }] },
  { name: "a skill's preferred model continues the same session", engine: "claude", meta: { skillRuntimeSwap: true }, skillModel: "sonnet", usage: true,
    turns: [{ text: "CLAUDE_STUB_WAIT_FOR_GO triage this", skillSwap: "failover-paths-swap" }] },
  // Added for the acceptance cases that cannot run on a served gateway (EMPTY-RESULT-02,
  // REL-RUNTIME-02): a takeover whose taker comes back empty, both ways round, and the Codex row of
  // the stored-session heal.
  { name: "claude sign-in fails before any tool, codex takes over and comes back empty", engine: "claude", usage: true,
    check: emptyTakeover("claude", "codex"), turns: [{ text: EMPTY_TAKEOVER_PROMPT.claude }] },
  { name: "every codex license at its limit, claude takes over and comes back empty", engine: "codex", usage: true,
    check: emptyTakeover("codex", "claude"), turns: [{ text: EMPTY_TAKEOVER_PROMPT.codex }] },
  { name: "codex stored session cannot be listed, healed on a fresh one", engine: "codex",
    turns: [{ text: "say hello" }, { text: "WRAP_CODEX_LIST_TURNS and continue" }],
    check: (played) => {
      const [first, second] = played.turns;
      const stored = first.threadSession;
      assert.ok(stored, "the first turn stored a Codex session");
      // Exactly one retry: the resume of the stored session, then ONE fresh attempt.
      assert.equal(second.attempts.length, 2, "the resume and exactly one fresh retry");
      assert.deepEqual(second.attempts.map((attempt: Record<string, any>) => attempt.engine), ["codex", "codex"], "no harness switch");
      assert.deepEqual(second.attempts[0].session, { fresh: false, id: stored }, "the first attempt resumes the stored session");
      assert.equal(second.attempts[1].session.fresh, true, "the retry starts a fresh session");
      assert.notEqual(second.attempts[1].session.id, stored);
      assert.ok(second.attempts[1].prompt.parts.includes("sessionLost"), "the retry carries the prior-context marker");
      assert.ok(second.attempts[1].prompt.endsWithRequest, "and the request itself");
      assert.equal(second.attempts[1].prompt.parts.includes("takeover"), false, "it is not a takeover");
      const result = second.outcome.result;
      assert.ok(result, `the healed turn answers: ${JSON.stringify(second.outcome)}`);
      assert.equal(result.engine, "codex");
      assert.notEqual(result.fellBack, true, "no harness switch");
      assert.match(String(result.content), /^Codex stub reply; resume=no;/, "answered by the fresh Codex session");
      assert.equal(second.events.some((event: Record<string, any>) => event?.kind === "answer_note"), false, "no takeover note");
    } },
];

const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "failover-paths" } })).toString("base64url")}.fixture`;

async function play(scenario: Scenario, index: number) {
  resetEngineCooldowns();
  saveSettings({
    engineLicenses: [], engine: scenario.engine, enginePool: "", engineFallback: scenario.fallback !== false, engineFallbackMode: "auto",
    engineEnabled: { claude: true, codex: true }, composioMode: "personal", memoryReviewEvery: 0, defaultClaudeModel: "", defaultCodexModel: "",
    ...(scenario.settings || {}),
  });
  let pool: string[] | "" = "";
  if (scenario.pool) {
    const record = createLicense({ kind: "codex-login", label: `Seat ${index}`, type: "business" }) as unknown as { id: string };
    mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "failover-paths" } }), { mode: 0o600 });
    pool = [record.id];
  }
  const user = `U_FAILOVER_${index}`;
  const channelId = `D_FAILOVER_${index}`;
  await setUser(user, { name: `Failover ${index}`, approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(channelId, { name: `failover-${index}`, type: "im", isDM: true });
  const meta = {
    channelId, name: entry.name, type: "im", isDM: true, template: "custom",
    engine: scenario.engine, allowNetwork: false, ...(pool ? { licensePool: pool } : {}),
    ...(scenario.name.startsWith("rejected model") ? { model: "opus" } : {}),
    ...(scenario.meta || {}),
  };
  await saveChannelMeta(entry.slug, meta);
  if (scenario.skillModel) {
    (putSkillRevision as (revision: Record<string, unknown>) => unknown)({ files: [{ path: "SKILL.md", content: `---\nname: Failover Paths Swap\ndescription: a skill that prefers ${scenario.skillModel}\nmodel: ${scenario.skillModel}\n---\n\n# Failover Paths Swap\n\nDo the thing.\n` }], ownerKind: "local" });
  }
  // One stored fact, so a fresh session's prompt leads with the memory catalog and its absence shows.
  const workDir = effectiveWorkDir(entry.slug, meta);
  mkdirSync(workDir, { recursive: true });
  await applyMemoryOperations(workDir, meta, [{ action: "add", text: "Reports go out on Fridays." }]);
  for (const [name, content] of Object.entries(scenario.files || {})) writeFileSync(path.join(workDir, name), content);
  const shapes = shaper(scenario.settings?.defaultCodexModel === CAPACITY_MODEL ? { [catalogAlternative]: "<catalog alternative>" } : {});
  const firstAudit = Number((getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id);
  const turns: unknown[] = [];
  let firstSessionId = "";
  activeBackend = scenario.noSignIn ? noSignInBackend : backend;
  const heldSlots: (() => void)[] = [];
  try {
    for (const turn of scenario.turns) {
      const threadKey = turn.threadKey || T1;
      if (scenario.pin) await setThreadEngine(entry.slug, threadKey, scenario.engine);
      if (turn.pinModel) await setThreadModel(entry.slug, threadKey, turn.pinModel);
      if (scenario.slotsHeld) {
        for (let i = 0; i < getRunConcurrency().maxConcurrentRuns; i += 1) heldSlots.push(await acquireRunSlot({ origin: "slack_foreground" }));
      }
      captured.length = 0;
      const events: unknown[] = [];
      const resolved: unknown[] = [];
      const forkSignals: unknown[] = [];
      let skillSwapAsked: unknown = "<not asked>";
      let streamed = "";
      let outcome: unknown;
      const stop = new AbortController();
      try {
        const running = runMessage({
          channelId, authorId: user, text: turn.text, threadKey, origin: "slack_foreground", preferCold: true,
          ...(turn.fallbackPolicy ? { fallbackPolicy: turn.fallbackPolicy } : {}),
          ...(turn.forkSourceSessionId ? { forkSourceSessionId: firstSessionId, getForkFallbackContext: async () => "Fork history copy\n\n" } : {}),
          ...(turn.forkSignal ? { onForkSessionResolved: (id: unknown) => { forkSignals.push(shapes.shape(id)); } } : {}),
          getFallbackContext: async () => "Conversation context\n\n",
          onDelta: (text: string) => { streamed += text; },
          onEvent: (event: any) => {
            events.push(shapes.shape(event));
            // The person presses stop while the turn is parked behind the held slots.
            if (scenario.slotsHeld && event?.kind === "run_queued") setImmediate(() => stop.abort());
          },
          onRuntimeResolved: (runtime: unknown) => { resolved.push(shapes.shape(runtime)); },
          signal: stop.signal,
        });
        running.catch(() => {});
        if (turn.skillSwap) {
          await until(() => hasSkillSwapHandler(skillSwapKey(entry.slug, threadKey)));
          skillSwapAsked = shapes.shape(await requestSkillSwap({ slug: entry.slug, threadKey, name: turn.skillSwap }));
          writeFileSync(path.join(workDir, ".cg-stub-go"), "go\n");
        }
        const result = await running;
        firstSessionId ||= String(result.sessionId || "");
        outcome = { result: shapes.shape(result) };
      } catch (error: any) {
        outcome = { error: { name: error.name, message: shapes.plain(String(error.message)), code: error.code ?? "<none>", details: shapes.shape(error.details), fallbackTried: shapes.shape(error.fallbackTried) } };
      }
      turns.push({
        attempts: captured.map((context) => attemptFacts(context, turn, shapes)),
        resolved, events, streamed: shapes.plain(streamed), outcome,
        threadSession: shapes.shape(await getSession(entry.slug, threadKey)),
        ...(turn.forkSignal ? { forkSignals } : {}),
        ...(turn.skillSwap ? { skillSwapAsked } : {}),
      });
    }
  } finally {
    activeBackend = backend;
    for (const release of heldSlots) release();
    if (scenario.slotsHeld) resetRunSlots();
  }
  const audit = (getDb().prepare("SELECT event, data FROM events WHERE id > ? AND (slug = ? OR channel = ?) ORDER BY id").all(firstAudit, entry.slug, channelId) as { event: string; data: string | null }[])
    .map((row) => ({ event: row.event, data: shapes.shape(row.data ? JSON.parse(row.data) : null) }));
  // What the ledger holds for the scenario's turns, in the order they were banked.
  const usage = scenario.usage
    ? ((await readUsage({ channelId })) as Record<string, unknown>[]).reverse()
      .map((row) => shapes.shape({ engine: row.engine, model: row.model, taskKind: row.taskKind, tokensIn: row.tokensIn, tokensOut: row.tokensOut, costUSD: row.costUSD }))
    : null;
  return { turns, audit, ...(usage ? { usage } : {}) };
}

const recorded: Record<string, unknown> = {};
const update = process.env.UPDATE_FAILOVER_PATHS === "1";
const golden: Record<string, unknown> = update ? {} : JSON.parse(readFileSync(goldenFile, "utf8"));

for (const [index, scenario] of SCENARIOS.entries()) {
  test(`failover path: ${scenario.name}`, async () => {
    const played = await play(scenario, index + 1);
    assert.ok(patched, "the capture seam was installed before the contract module loaded");
    recorded[scenario.name] = played;
    if (!update) assert.deepEqual(played, golden[scenario.name], "what a turn does after its pre-attempt stages changed (see the header of this test)");
    scenario.check?.(played as Played);
  });
}

// EMPTY-RESULT-02 end to end: what the attempt loop returns for a takeover whose taker came back
// empty must be refused by the shared lifecycle as an empty result naming the taker. Played on a
// fresh conversation of its own, outside the recorded matrix.
for (const from of ["claude", "codex"] as const) {
  test(`DEFECT (EMPTY-RESULT-02) a real takeover from ${from} that came back empty is refused as an empty result naming the taker`, async () => {
    const { refuseEmptyResult, emptyResultText } = await import("../src/gateway/turn-lifecycle.ts");
    const to = from === "claude" ? "codex" : "claude";
    const played = await play({ name: `empty takeover from ${from}`, engine: from, turns: [{ text: EMPTY_TAKEOVER_PROMPT[from] }] }, from === "claude" ? 901 : 902) as Played;
    const result = played.turns[0].outcome.result;
    assert.equal(result?.engine, to);
    let banked = 0;
    await assert.rejects(
      (refuseEmptyResult as (answer: unknown, bank: () => Promise<void>) => Promise<void>)(result, async () => { banked += 1; }),
      { message: emptyResultText(to) },
      `the taker's empty answer is delivered as an answer instead: content ${JSON.stringify(result?.content)}`,
    );
    assert.equal(banked, 1);
  });
}

test("the recorded matrix is complete", () => {
  if (update) {
    writeFileSync(goldenFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(golden).sort(), SCENARIOS.map((scenario) => scenario.name).sort());
});
