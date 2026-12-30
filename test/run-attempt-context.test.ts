// Characterization of the context a turn hands its harness (src/gateway/attempt-context.ts).
//
// The orchestrator builds that context at two places: the turn's own attempt and the attempt of a
// harness or license that takes the turn over. They were two hand-copied object literals, and a
// fact added to one and not the other only showed when a turn failed over. This test drives the
// REAL orchestrator against the stub CLIs for a matrix of turns (both directions between Claude
// and Codex, container and host, a pooled second license, Clean on and off, warm and cold), records
// the exact object each attempt passed to its adapter, and compares its shape with a recorded one.
// The recording was made BEFORE the two literals became one builder, so a difference here is a
// behaviour change of that builder, and the differences the two attempts keep on purpose are
// asserted by name below.
//
// What is compared: every key, every plain value, and the IDENTITY of everything else. A function,
// a runtime target, a long text or a per-run value (a session id, a signed capability, a file under
// the scratch root) is replaced by a numbered placeholder, numbered in the order the keys sort, so
// "the fallback got the primary's capability" still shows as a changed number while a reworded
// preamble does not. The prompt text itself is assembled by the caller and is outside this test.
//
// A deliberate change to the context (a new key, a new value) is recorded with
//   UPDATE_ATTEMPT_CONTEXT=1 node scripts/run-tests.mjs test/run-attempt-context.test.ts
// and the diff of test/fixtures/run-attempt-context.json is reviewed like code.
import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv } from "./helpers.js";

type Captured = Record<string, any>;
const captured: Captured[] = [];
(globalThis as any).__cgAttemptContexts = captured;

// The adapters are frozen and the two call sites sit in one function, so the only seam that needs
// no change to production code is the contract check both contexts pass through on their way to
// `adapter.run`: the loader hands the test a copy of that module which also records its argument.
const VALIDATE = "export function validateRunContext(context) {";
let patched = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/engines/contract.js")) return result;
    const source = String(result.source);
    if (!source.includes(VALIDATE)) throw new Error("validateRunContext moved: update the capture seam of this test");
    patched = true;
    return { ...result, source: source.replace(VALIDATE, `${VALIDATE}\n  globalThis.__cgAttemptContexts?.push(context);`) };
  },
});

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
const goldenFile = path.join(fixtureBin, "run-attempt-context.json");
ensureTestEnv();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { setThreadSudo } = await import("../src/gateway/thread-engine.js");
const { createLicense } = await import("../src/config/engine-licenses.js");
const { licenseLoginHome } = await import("../src/engines/license-state.js");

const backend = createFakeRuntimeBackend();
// run.js is unchecked JavaScript: its test seam's parameter is inferred from a `null` default.
const resolveThrough = setRuntimeResolver as (resolver: ((slug: string, meta: any, options: any) => unknown) | null) => void;
const inContainer = () => resolveThrough((slug, meta, options) => fakeTarget(backend, slug, meta, options));
const onHost = () => resolveThrough(null);

// ── The shape of a context ───────────────────────────────────────────────────────────────────
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LICENSE_ID = /\b(codex|claude)-lic-[0-9a-f]{8}\b/g;
// A moment in milliseconds (the expiry inside a login fingerprint).
const EPOCH_MS = /\b1\d{12}\b/g;
const LONG_TEXT = 120;

function shaper() {
  const ids = new Map<unknown, string>();
  const named = (kind: string, value: unknown) => {
    if (!ids.has(value)) ids.set(value, `<${kind}#${[...ids.values()].filter((id) => id.startsWith(`<${kind}#`)).length + 1}>`);
    return ids.get(value) as string;
  };
  // The container home is fixed even when the test runner has a different HOME.
  const roots = ["/home/agent", process.env.CHANNELGATE_DIR, process.env.CG_WORKSPACE_DIR, process.env.HOME, process.env.TMPDIR]
    .filter((dir): dir is string => Boolean(dir)).sort((a, b) => b.length - a.length);
  const text = (value: string) => {
    let out = value;
    for (const root of roots) out = out.split(root).join("<scratch>");
    out = out.replace(LICENSE_ID, (id) => named("license", id)).replace(UUID, (id) => named("uuid", id.toLowerCase())).replace(EPOCH_MS, "<time>");
    // A long or opaque text (a prompt, an MCP payload, a signed capability, a digest) is compared
    // by identity: which variable reached the key, not what the variable said.
    if (value.length > LONG_TEXT || /^[A-Za-z0-9_\-.=+/]{40,}$/.test(value)) return named("text", value);
    return out;
  };
  const shape = (value: any, key = "", seen = new Set<unknown>()): unknown => {
    if (typeof value === "function") return named("function", value);
    if (typeof value === "string") return text(value);
    if (value === undefined) return "<undefined>";
    if (value === null || typeof value !== "object") return value;
    if (value instanceof AbortSignal) return named("signal", value);
    // WHERE the attempt runs: the backend object is the test's own; what matters is which target
    // an attempt got, where it runs and whose credential facts it carries.
    if (key === "target") return { is: named("target", value), backend: value.backend, engine: text(String(value.meta?.engine ?? "<undefined>")), artifactDir: text(String(value.artifactDir || "")) };
    if (seen.has(value)) return named("cycle", value);
    seen.add(value);
    const out = Array.isArray(value)
      ? value.map((item) => shape(item, key, seen))
      : Object.fromEntries(Object.keys(value).sort().map((name) => [text(name), shape(value[name], name, seen)]));
    seen.delete(value);
    return out;
  };
  return shape;
}

// ── The matrix ───────────────────────────────────────────────────────────────────────────────
const LIMITED: Record<string, string> = { claude: "CLAUDE_STUB_LIMIT_FAIL_SAFE", codex: "CODEX_STUB_LIMIT_FAIL_SAFE" };
const jwt = () => `${Buffer.from('{"alg":"RS256"}').toString("base64url")}.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864000, "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_account_id: "attempt-context" } })).toString("base64url")}.fixture`;

type Scenario = {
  name: string;
  from: "claude" | "codex";
  /** The harness or license expected to take the turn over. */
  to: "claude" | "codex" | "pool";
  host?: boolean;
  lean?: boolean;
  keepAlive?: string;
  preferCold?: boolean;
  /** No takeover: one attempt that answers. */
  answers?: boolean;
};
const SCENARIOS: Scenario[] = [
  { name: "codex to claude, container", from: "codex", to: "claude", preferCold: true },
  { name: "claude to codex, container, warm keep-alive", from: "claude", to: "codex", keepAlive: "600", preferCold: true },
  { name: "codex to claude, container, Clean", from: "codex", to: "claude", lean: true, preferCold: true },
  { name: "claude to codex, container, Clean, not asked to start cold", from: "claude", to: "codex", lean: true },
  { name: "codex to a pooled second license, container", from: "codex", to: "pool", preferCold: true },
  { name: "codex to a pooled second license, container, Clean", from: "codex", to: "pool", lean: true, preferCold: true },
  { name: "claude to codex, host", from: "claude", to: "codex", host: true, preferCold: true },
  { name: "codex to claude, host, Clean", from: "codex", to: "claude", host: true, lean: true, preferCold: true },
  { name: "claude answers, container", from: "claude", to: "claude", answers: true, preferCold: true },
  { name: "codex answers, host, Clean", from: "codex", to: "codex", answers: true, host: true, lean: true },
];

async function attempts(scenario: Scenario, index: number) {
  resetEngineCooldowns();
  process.env.SESSION_KEEPALIVE = scenario.keepAlive || "0";
  saveSettings({ engineLicenses: [], engine: scenario.from, enginePool: "", engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
  let pool: string[] | "" = "";
  if (scenario.to === "pool") {
    const record = createLicense({ kind: "codex-login", label: `Seat ${index}`, type: "business" }) as unknown as { id: string };
    mkdirSync(licenseLoginHome(record.id), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(licenseLoginHome(record.id), "auth.json"), JSON.stringify({ tokens: { access_token: jwt(), refresh_token: "fixture-refresh", account_id: "attempt-context" } }), { mode: 0o600 });
    pool = [record.id];
  }
  const user = `U_ATTEMPT_${index}`;
  const channelId = `D_ATTEMPT_${index}`;
  await setUser(user, { name: `Attempt ${index}`, approved: true, isAdmin: Boolean(scenario.host) });
  const entry = await upsertChannelEntry(channelId, { name: `attempt-${index}`, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, {
    channelId, name: entry.name, type: "im", isDM: true, template: "custom",
    engine: scenario.from, cleanMode: Boolean(scenario.lean), allowNetwork: false, ...(pool ? { licensePool: pool } : {}),
  });
  const threadKey = `77${String(index).padStart(2, "0")}.010`;
  if (scenario.host) { onHost(); await setThreadSudo(entry.slug, threadKey, true); } else inContainer();
  const text = scenario.answers ? "say hello" : scenario.to === "pool" ? "CODEX_STUB_LIMIT_DEFAULT_LICENSE" : LIMITED[scenario.from];
  captured.length = 0;
  const result = await runMessage({
    channelId, authorId: user, text, threadKey, origin: "slack_foreground",
    ...(scenario.preferCold ? { preferCold: true } : {}),
    getFallbackContext: async () => "Conversation context\n\n",
    onDelta: () => {}, onEvent: () => {}, signal: new AbortController().signal,
  });
  return { result, contexts: [...captured], pool, entry, threadKey };
}

const recorded: Record<string, unknown> = {};
const update = process.env.UPDATE_ATTEMPT_CONTEXT === "1";
const golden: Record<string, unknown> = update ? {} : JSON.parse(readFileSync(goldenFile, "utf8"));

for (const [index, scenario] of SCENARIOS.entries()) {
  test(`attempt context: ${scenario.name}`, async () => {
    const { result, contexts, pool, entry, threadKey } = await attempts(scenario, index + 1);
    assert.ok(patched, "the capture seam was installed before the contract module loaded");
    const [primary, fallback] = contexts;
    if (scenario.answers) {
      assert.equal(contexts.length, 1, "one attempt answered");
      assert.equal(result.engine, scenario.from);
    } else {
      assert.equal(contexts.length, 2, "the turn's own attempt, then the takeover");
      assert.equal(result.engine, scenario.to === "pool" ? pool[0] : scenario.to, "precondition: the turn really moved");
      assert.equal(primary.target.backend, scenario.host ? "host" : "container");

      // The differences the two attempts keep on purpose, by name.
      const a = primary.runtime, b = fallback.runtime;
      assert.deepEqual(Object.keys(a).filter((key) => !(key in b)), [], "the turn's own attempt carries no fact a takeover lacks");
      assert.equal(b.forkSourceSessionId, "", "a takeover never forks natively: the source session belongs to the license that failed");
      assert.deepEqual(Object.keys(b).filter((key) => !(key in a)), [], "a takeover carries no fact the turn's own attempt lacks");
      assert.deepEqual(Object.keys(primary).sort(), Object.keys(fallback).sort());
      assert.equal(a.preferCold, Boolean(scenario.preferCold));
      assert.equal(b.preferCold, true, "a takeover always starts cold");
      assert.equal(a.keepAliveMs, Number(scenario.keepAlive || 0));
      assert.equal(b.keepAliveMs, 0, "a takeover is never kept warm");
      const fallbackEngine = scenario.to === "pool" ? pool[0] : scenario.to;
      assert.equal(a.poolKey, `${entry.slug}::${threadKey}`);
      assert.equal(b.poolKey, `${entry.slug}::${threadKey}::${fallbackEngine}-fallback`, "a takeover keeps its own session beside the thread's");
      assert.notEqual(a.onSessionResolved, b.onSessionResolved);
      assert.notEqual(primary.policy, fallback.policy, "each harness compiles its own confinement");
      for (const context of contexts) {
        assert.equal(context.runtime.target, context.target, "the target is mirrored into the runtime bag");
        assert.equal(context.runtime.claudeOauthToken, context.claudeOauthToken);
        assert.equal(context.runtime.artifactDir, context.artifactDir);
        assert.equal(context.artifactDir, context.target.artifactDir);
      }
      // Everything not named above is the SAME value in both attempts.
      const own = new Set(["target", "claudeOauthToken", "claudeTokenFingerprint", "artifactDir", "preferCold", "keepAliveMs", "poolKey", "onSessionResolved", "forkSourceSessionId",
        "mcpConfigFile", "mcpConfigJson", "mcpConfigFingerprint", "gatewayCapability", "model", "effort", "allowedMcps", "instructionFile", "pluginMcpServers", "managedMcpServers"]);
      for (const key of Object.keys(a).filter((name) => !own.has(name))) assert.equal(b[key], a[key], `runtime.${key} is shared by both attempts`);
      assert.equal(fallback.origin, primary.origin);
      assert.equal(fallback.cwd, primary.cwd);
      assert.deepEqual(fallback.principal, primary.principal);
    }

    const shape = shaper();
    const shaped = { primary: shape(primary), ...(fallback ? { fallback: shape(fallback) } : {}) };
    recorded[scenario.name] = shaped;
    if (!update) assert.deepEqual(shaped, golden[scenario.name], "the context an attempt hands its harness changed (see the header of this test)");
  });
}

test("the recorded matrix is complete", () => {
  if (update) {
    writeFileSync(goldenFile, `${JSON.stringify(recorded, null, 2)}\n`);
    return;
  }
  assert.deepEqual(Object.keys(golden).sort(), SCENARIOS.map((scenario) => scenario.name).sort());
});
