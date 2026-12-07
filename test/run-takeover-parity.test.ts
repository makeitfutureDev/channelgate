// A license or harness that takes a turn over is an attempt like the turn's own
// (src/gateway/run-attempts/attempt.ts and takeover.ts). What must hold, by name:
//
//   - the credential it is handed is the one resolved for the license that RUNS, through the same
//     resolver the turn's own attempt uses: the gateway's relayed Claude login for the license
//     that uses it, nothing for every other license (those resolve their own sign-in at their own
//     spawn, from the runtime target re-pointed at them), and never the login of the license that
//     just failed;
//   - a license with no resolvable login refuses the takeover before anything spawns, in the
//     runtime's own words;
//   - a fork turn that is taken over starts a fresh session (no native fork: the source session
//     belongs to the license that failed) that is handed the source thread's history copy;
//   - a takeover whose own stored session is gone starts fresh WITH the thread, like the turn's
//     own session heal.
//
// It drives the REAL orchestrator against the stub CLIs, with the capture seam of
// test/run-failover-paths.test.ts (which records the whole matrix; this file states the rules).
import path from "node:path";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

type Captured = Record<string, any>;
const captured: Captured[] = [];
(globalThis as any).__cgTakeoverContexts = captured;

const VALIDATE = "export function validateRunContext(context) {";
let patched = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/engines/contract.js")) return result;
    const source = String(result.source);
    if (!source.includes(VALIDATE)) throw new Error("validateRunContext moved: update the capture seam of this test");
    patched = true;
    return { ...result, source: source.replace(VALIDATE, `${VALIDATE}\n  globalThis.__cgTakeoverContexts?.push(context);`) };
  },
});

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
process.env.SESSION_KEEPALIVE = "0";

// A stored session the Claude CLI no longer has: only a resume fails.
const wrapBin = path.join(process.env.TMPDIR || fixtureBin, "takeover-parity-bin");
mkdirSync(wrapBin, { recursive: true });
writeFileSync(path.join(wrapBin, "claude"), `#!/bin/sh
case "$*" in *WRAP_SESSION_GONE*)
  for arg in "$@"; do
    if [ "$arg" = "-r" ]; then echo "No conversation found with session ID: 00000000-0000-0000-0000-000000000000" >&2; exit 1; fi
  done ;;
esac
exec "${fixtureBin}/claude" "$@"
`);
chmodSync(path.join(wrapBin, "claude"), 0o755);
process.env.PATH = `${wrapBin}${path.delimiter}${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;

const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { saveSession } = await import("../src/gateway/sessions.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");
const { codexHarnessFor } = await import("../src/gateway/channel-codex-paths.js");
const { operatorClaudeConfigDir } = await import("../src/gateway/claude-login.js");
const { effectiveWorkDir } = await import("../src/gateway/folders.js");
const { applyMemoryOperations } = await import("../src/gateway/channel-memory.js");

const backend = createFakeRuntimeBackend();
(setRuntimeResolver as (resolver: ((slug: string, meta: any, options: any) => unknown) | null) => void)((slug, meta, options) => fakeTarget(backend, slug, meta, options));

const OPERATOR_TOKEN = "sk-ant-oat01-test-suite"; // the stub operator login of test/helpers.js
const CATALOG = /\[Channel memory catalog/;
const TRANSCRIPT = /Conversation context/;
const FORK_HISTORY = /Fork history copy/;
const HAND_OVER = /The previous engine \(.*\) could not finish this turn/;
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "takeover-parity" } })).toString("base64url")}.fixture`;

let seq = 0;
async function channel({ engine, pool = "" }: { engine: string; pool?: string[] | "" }) {
  seq += 1;
  resetEngineCooldowns();
  const user = `U_TAKEOVER_${seq}`;
  const channelId = `D_TAKEOVER_${seq}`;
  await setUser(user, { name: `Takeover ${seq}`, approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(channelId, { name: `takeover-${seq}`, type: "im", isDM: true });
  const meta = { channelId, name: entry.name, type: "im", isDM: true, template: "custom", engine, allowNetwork: false, ...(pool ? { licensePool: pool } : {}) };
  await saveChannelMeta(entry.slug, meta);
  // One stored fact, so a prompt that leads with the memory catalog shows it.
  const workDir = effectiveWorkDir(entry.slug, meta);
  mkdirSync(workDir, { recursive: true });
  await applyMemoryOperations(workDir, meta, [{ action: "add", text: "Reports go out on Fridays." }]);
  return { user, channelId, entry };
}

function settings(engine: string) {
  saveSettings({
    engineLicenses: [], engine, enginePool: "", engineFallback: true, engineFallbackMode: "auto",
    engineEnabled: { claude: true, codex: true }, composioMode: "personal", memoryReviewEvery: 0, defaultClaudeModel: "", defaultCodexModel: "",
  });
}

async function turn(at: { user: string; channelId: string }, text: string, threadKey: string, extra: Record<string, unknown> = {}) {
  captured.length = 0;
  let result: Record<string, any> | null = null;
  let error: any = null;
  try {
    result = await runMessage({
      channelId: at.channelId, authorId: at.user, text, threadKey, origin: "slack_foreground", preferCold: true,
      getFallbackContext: async () => "Conversation context\n\n",
      onDelta: () => {}, onEvent: () => {}, signal: new AbortController().signal,
      ...extra,
    });
  } catch (caught) { error = caught; }
  assert.ok(patched, "the capture seam was installed before the contract module loaded");
  return { result, error, contexts: [...captured] };
}

test("a second Claude license that takes over is not handed the first license's login", async () => {
  settings("claude");
  const seat = createLicense({ kind: "claude-login", label: "Second seat", type: "business" }) as unknown as { id: string };
  mkdirSync(licenseLoginHome(seat.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(seat.id), ".credentials.json"), JSON.stringify({ claudeAiOauth: {
    accessToken: "sk-ant-oat01-second-seat-fixture", refreshToken: "second-seat-refresh", expiresAt: Date.now() + 3_600_000, refreshTokenExpiresAt: Date.now() + 86_400_000,
  } }), { mode: 0o600 });
  const at = await channel({ engine: "claude", pool: [seat.id] });
  const { contexts } = await turn(at, "CLAUDE_STUB_LIMIT_FAIL_SAFE", "7901.010");
  const [own, takeover] = contexts;
  assert.equal(own.target.meta.engine, "claude");
  assert.equal(own.claudeOauthToken, OPERATOR_TOKEN, "precondition: the turn's own attempt is handed the gateway's relayed login");
  assert.ok(takeover, "the selection's second license was tried");
  assert.equal(takeover.target.meta.engine, seat.id, "the takeover runs on the target re-pointed at the license that runs");
  // The license resolves its OWN sign-in at its spawn (engines/license-adapters.js), from that
  // target. The first license's login has no business in its context.
  assert.equal(takeover.claudeOauthToken, "", "not the first license's login");
  assert.equal(takeover.runtime.claudeOauthToken, "");
  assert.equal(takeover.runtime.claudeTokenFingerprint, "", "nor its fingerprint");
  assert.ok(!JSON.stringify({ ...takeover, target: null, runtime: { ...takeover.runtime, target: null, signal: null } }).includes(OPERATOR_TOKEN));
});

test("the other harness that takes over is handed the credential of the license that runs", async () => {
  // Claude to Codex: Codex is not handed the Claude login that just failed.
  settings("claude");
  let at = await channel({ engine: "claude" });
  let played = await turn(at, "CLAUDE_STUB_LIMIT_FAIL_SAFE", "7902.010");
  assert.equal(played.result?.engine, "codex", "precondition: Codex took the turn over");
  assert.equal(played.contexts[1].target.meta.engine, "codex");
  assert.equal(played.contexts[1].claudeOauthToken, "", "what a Codex turn of its own is handed");
  assert.equal(played.contexts[1].runtime.claudeTokenFingerprint, "");

  // Codex to Claude: the relay resolved for Claude, which the turn itself never needed.
  settings("codex");
  at = await channel({ engine: "codex" });
  played = await turn(at, "CODEX_STUB_LIMIT_FAIL_SAFE", "7902.020");
  assert.equal(played.result?.engine, "claude", "precondition: Claude took the turn over");
  assert.equal(played.contexts[0].claudeOauthToken, "");
  assert.equal(played.contexts[1].claudeOauthToken, OPERATOR_TOKEN);
  assert.match(played.contexts[1].runtime.claudeTokenFingerprint, /^operator\|/);
});

test("a Codex license that takes over runs as itself: its own target, login and session directory", async () => {
  settings("codex");
  const seat = createLicense({ kind: "codex-login", label: "Codex seat", type: "business" }) as unknown as { id: string };
  mkdirSync(licenseLoginHome(seat.id), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(licenseLoginHome(seat.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "takeover-parity" } }), { mode: 0o600 });
  const at = await channel({ engine: "codex", pool: [seat.id] });
  const { result, contexts } = await turn(at, "CODEX_STUB_LIMIT_DEFAULT_LICENSE", "7903.010");
  assert.equal(result?.engine, seat.id, "precondition: the second license answered");
  const [own, takeover] = contexts;
  assert.notEqual(takeover.target, own.target, "its own view of the runtime");
  assert.equal(takeover.target.backend, own.target.backend, "the same machine boundary");
  // What the Codex runner resolves the relayed sign-in from (egress/grants.js containerCodexCredential).
  assert.equal(takeover.target.meta.engine, seat.id);
  assert.equal(takeover.target.meta.codexHarness, codexHarnessFor(seat.id));
  assert.equal(takeover.claudeOauthToken, "");
});

test("a license with no resolvable login refuses the takeover before anything spawns", async () => {
  settings("codex");
  const login = path.join(operatorClaudeConfigDir(), ".credentials.json");
  renameSync(login, `${login}.aside`);
  try {
    const at = await channel({ engine: "codex" });
    const { error, contexts } = await turn(at, "CODEX_STUB_LIMIT_FAIL_SAFE", "7904.010");
    assert.ok(error, "the turn did not answer");
    assert.deepEqual(contexts.map((context) => context.target.meta.engine), ["codex"], "Claude never reached a spawn");
    const said = JSON.stringify([error.message, error.details, error.fallbackTried]);
    assert.match(said, /This channel runs in a container, but /, "the remedy is named");
    assert.ok(!said.includes(OPERATOR_TOKEN));
  } finally {
    renameSync(`${login}.aside`, login);
  }
});

test("a fork turn that is taken over starts fresh, with the source thread's history", async () => {
  settings("claude");
  const at = await channel({ engine: "claude" });
  const first = await turn(at, "say hello", "7905.010");
  const source = String(first.result?.sessionId || "");
  assert.ok(source, "precondition: a session to fork from");
  const fork = { forkSourceSessionId: source, getForkFallbackContext: async () => "Fork history copy\n\n" };

  let played = await turn(at, "CLAUDE_STUB_LIMIT_FAIL_SAFE", "7905.020", fork);
  assert.equal(played.result?.engine, "codex", "precondition: Codex took the fork turn over");
  let [own, takeover] = played.contexts;
  assert.equal(own.runtime.forkSourceSessionId, source, "the turn's own attempt forks natively");
  assert.doesNotMatch(own.prompt, CATALOG, "and continues a session that has the catalog already");
  // The source session belongs to the license that failed: the takeover cannot fork it.
  assert.equal(takeover.runtime.forkSourceSessionId, "", "no native fork");
  assert.deepEqual(takeover.session, { id: "", fresh: true });
  assert.match(takeover.prompt, CATALOG, "a fresh session that continues none leads with the catalog");
  assert.match(takeover.prompt, FORK_HISTORY, "the source thread's history is not lost");
  assert.match(takeover.prompt, HAND_OVER);
  assert.ok(takeover.prompt.indexOf("Fork history copy") < takeover.prompt.indexOf("Conversation context"), "the source thread first, then the fork's own thread");
  assert.ok(takeover.prompt.endsWith("CLAUDE_STUB_LIMIT_FAIL_SAFE"));

  // The fork's own thread has nothing yet (its first message): the history copy alone carries it.
  resetEngineCooldowns(); // or the limit just met sends this thread straight to Codex
  played = await turn(at, "CLAUDE_STUB_LIMIT_FAIL_SAFE", "7905.030", { ...fork, getFallbackContext: async () => "" });
  [own, takeover] = played.contexts;
  assert.equal(takeover.target.meta.engine, "codex");
  assert.match(takeover.prompt, FORK_HISTORY);
  assert.doesNotMatch(takeover.prompt, TRANSCRIPT);
  assert.match(takeover.prompt, HAND_OVER, "and it is told what the history is");
});

test("a takeover whose stored session is gone starts fresh with the thread, like a session heal", async () => {
  settings("codex");
  const at = await channel({ engine: "codex" });
  const threadKey = "7906.010";
  // A session the takeover kept from an earlier turn of this thread, which its CLI no longer has.
  await saveSession(at.entry.slug, `${threadKey}::claude-fallback`, "11111111-2222-4333-8444-555555555555", "claude");
  const { result, contexts } = await turn(at, "CODEX_STUB_LIMIT_FAIL_SAFE WRAP_SESSION_GONE", threadKey);
  assert.equal(result?.engine, "claude", "precondition: Claude took the turn over");
  assert.deepEqual(contexts.map((context) => [context.target.meta.engine, context.session.fresh]), [["codex", true], ["claude", false], ["claude", true]]);
  const [, resumed, healed] = contexts;
  assert.doesNotMatch(resumed.prompt, TRANSCRIPT, "a resumed takeover session has the thread already");
  assert.doesNotMatch(resumed.prompt, CATALOG);
  assert.match(healed.prompt, CATALOG);
  assert.match(healed.prompt, TRANSCRIPT, "the fresh session is handed the thread");
  assert.match(healed.prompt, HAND_OVER);
  assert.ok(healed.prompt.endsWith("CODEX_STUB_LIMIT_FAIL_SAFE WRAP_SESSION_GONE"));
});
