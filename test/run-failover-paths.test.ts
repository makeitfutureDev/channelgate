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

// Two failures the shared stubs do not play, in front of the Claude stub: a stored session the CLI
// no longer has (only a resume fails, so the healed fresh attempt answers), and a process that is
// killed outright.
const wrapBin = path.join(process.env.TMPDIR || fixtureBin, "failover-paths-bin");
mkdirSync(wrapBin, { recursive: true });
writeFileSync(path.join(wrapBin, "claude"), `#!/bin/sh
case "$*" in *WRAP_SESSION_GONE*)
  for arg in "$@"; do
    if [ "$arg" = "-r" ]; then echo "No conversation found with session ID: 00000000-0000-0000-0000-000000000000" >&2; exit 1; fi
  done ;;
esac
case "$*" in *WRAP_KILLED*) kill -KILL $$ ;; esac
exec "${fixtureBin}/claude" "$@"
`);
chmodSync(path.join(wrapBin, "claude"), 0o755);
process.env.PATH = `${wrapBin}${path.delimiter}${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;

const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { setThreadEngine } = await import("../src/gateway/thread-engine.js");
const { getSession } = await import("../src/gateway/sessions.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { getDb } = await import("../src/db/index.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { applyMemoryOperations } = await import("../src/gateway/channel-memory.js");

const backend = createFakeRuntimeBackend();
// run.js is unchecked JavaScript: its test seam's parameter is inferred from a `null` default.
(setRuntimeResolver as (resolver: ((slug: string, meta: any, options: any) => unknown) | null) => void)((slug, meta, options) => fakeTarget(backend, slug, meta, options));

// ── Shapes ───────────────────────────────────────────────────────────────────────────────────
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LICENSE_ID = /\b(codex|claude)-lic-[0-9a-f]{8}\b/g;
// A moment: epoch milliseconds, epoch seconds, or an ISO timestamp.
const MOMENT = /\b1\d{12}\b|\b1\d{9}\b|\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;
const LONG_TEXT = 400;
// Measured, not decided: a duration or a clock reading differs between two runs of one path.
const MEASURED = /^(durationMs|durationApiMs|ts|startedAt|endedAt|finishedAt|elapsedMs|waitedMs|ttftMs)$/;

function shaper() {
  const ids = new Map<unknown, string>();
  const named = (kind: string, value: unknown) => {
    if (!ids.has(value)) ids.set(value, `<${kind}#${[...ids.values()].filter((id) => id.startsWith(`<${kind}#`)).length + 1}>`);
    return ids.get(value) as string;
  };
  const roots = [process.env.CHANNELGATE_DIR, process.env.CG_WORKSPACE_DIR, process.env.HOME, process.env.TMPDIR]
    .filter((dir): dir is string => Boolean(dir)).sort((a, b) => b.length - a.length);
  const plain = (value: string) => {
    let out = value;
    for (const root of roots) out = out.split(root).join("<scratch>");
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
  return { shape, plain, named };
}

// The parts a prompt is assembled from, by what only that part says. The words themselves are
// pinned by the digest (of the prompt with per-run values replaced).
const PROMPT_PARTS: Record<string, RegExp> = {
  memoryCatalog: /\[Channel memory catalog/,
  transcript: /Conversation context/,
  sessionLost: /previous session for this thread was lost/,
  takeover: /The previous engine \(.*\) could not finish this turn/,
  forkHistory: /Fork history copy/,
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
    model: r.model, effort: r.effort, preferCold: r.preferCold, keepAliveMs: r.keepAliveMs,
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
  turns: Turn[];
};
const T1 = "7801.010";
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
  };
  await saveChannelMeta(entry.slug, meta);
  // One stored fact, so a fresh session's prompt leads with the memory catalog and its absence shows.
  const workDir = effectiveWorkDir(entry.slug, meta);
  mkdirSync(workDir, { recursive: true });
  await applyMemoryOperations(workDir, meta, [{ action: "add", text: "Reports go out on Fridays." }]);
  const shapes = shaper();
  const firstAudit = Number((getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get() as { id: number }).id);
  const turns: unknown[] = [];
  let firstSessionId = "";
  for (const turn of scenario.turns) {
    const threadKey = turn.threadKey || T1;
    if (scenario.pin) await setThreadEngine(entry.slug, threadKey, scenario.engine);
    captured.length = 0;
    const events: unknown[] = [];
    const resolved: unknown[] = [];
    let streamed = "";
    let outcome: unknown;
    try {
      const result = await runMessage({
        channelId, authorId: user, text: turn.text, threadKey, origin: "slack_foreground", preferCold: true,
        ...(turn.fallbackPolicy ? { fallbackPolicy: turn.fallbackPolicy } : {}),
        ...(turn.forkSourceSessionId ? { forkSourceSessionId: firstSessionId, getForkFallbackContext: async () => "Fork history copy\n\n" } : {}),
        getFallbackContext: async () => "Conversation context\n\n",
        onDelta: (text: string) => { streamed += text; },
        onEvent: (event: unknown) => { events.push(shapes.shape(event)); },
        onRuntimeResolved: (runtime: unknown) => { resolved.push(shapes.shape(runtime)); },
        signal: new AbortController().signal,
      });
      firstSessionId ||= String(result.sessionId || "");
      outcome = { result: shapes.shape(result) };
    } catch (error: any) {
      outcome = { error: { name: error.name, message: shapes.plain(String(error.message)), code: error.code ?? "<none>", details: shapes.shape(error.details), fallbackTried: shapes.shape(error.fallbackTried) } };
    }
    turns.push({
      attempts: captured.map((context) => attemptFacts(context, turn, shapes)),
      resolved, events, streamed: shapes.plain(streamed), outcome,
      threadSession: shapes.shape(await getSession(entry.slug, threadKey)),
    });
  }
  const audit = (getDb().prepare("SELECT event, data FROM events WHERE id > ? AND (slug = ? OR channel = ?) ORDER BY id").all(firstAudit, entry.slug, channelId) as { event: string; data: string | null }[])
    .map((row) => ({ event: row.event, data: shapes.shape(row.data ? JSON.parse(row.data) : null) }));
  return { turns, audit };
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
  });
}

test("the recorded matrix is complete", () => {
  if (update) {
    writeFileSync(goldenFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(golden).sort(), SCENARIOS.map((scenario) => scenario.name).sort());
});
