// A resumed session is told when the conversation's instruction file changed since it started.
//
// Claude Code replays a session's FIRST system prompt on every resume and ignores the
// --append-system-prompt-file it is handed then (live QA, 2026-12-12: Auto turned off mid-thread,
// the thread still answered "Auto on"). The engine declares that (`resumeKeepsInstructions`), and
// src/gateway/session-instructions.ts records, per session, the digest of the file it last saw; an
// attempt that resumes such a session after the file changed leads with the current text (or, above
// the cap, with an order to read the file). Codex reads the file again every turn and is told
// nothing. Every attempt also states Mode and Auto for THIS attempt (src/gateway/runtime-access.js).
//
// The run-path cases drive the REAL orchestrator against the stub CLIs and read the prompt each
// attempt handed its harness through the contract check every context passes on its way to
// `adapter.run` (the seam test/run-attempt-context.test.ts uses).
import path from "node:path";
import { symlinkSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

type Captured = Record<string, any>;
const captured: Captured[] = [];
(globalThis as any).__cgInstructionContexts = captured;
const VALIDATE = "export function validateRunContext(context) {";
let patched = false;
(nodeModule as any).registerHooks({
  load(url: string, context: unknown, nextLoad: (url: string, context: unknown) => { source?: unknown }) {
    const result = nextLoad(url, context);
    if (!url.endsWith("/src/engines/contract.js")) return result;
    const source = String(result.source);
    if (!source.includes(VALIDATE)) throw new Error("validateRunContext moved: update the capture seam of this test");
    patched = true;
    return { ...result, source: source.replace(VALIDATE, `${VALIDATE}\n  globalThis.__cgInstructionContexts?.push(context);`) };
  },
});

const fixtureBin = path.join(fileURLToPath(new URL("..", import.meta.url)), "test", "fixtures");
ensureTestEnv();
process.env.PATH = `${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;
process.env.SESSION_KEEPALIVE = "0";

const { validateEngineAdapter } = await import("../src/engines/contract.js");
const registry = await import("../src/engines/registry.js");
const { ENGINE_IDS } = registry;
const { toolListing } = await import("./fixtures/gateway-tool-listing.ts");
const { mintedCapabilityClaims } = await import("../src/gateway/mcp-capability.js");
const instructions = await import("../src/gateway/session-instructions.ts");
const { postureSwitchesNote, runtimeAccessPreamble } = await import("../src/gateway/runtime-access.js");
const { createFakeRuntimeBackend, fakeTarget } = await import("./runtime-fake.js");
const { setUser, upsertChannelEntry, saveChannelMeta, getChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns, setRuntimeResolver } = await import("../src/gateway/run.js");
const { adapterFor } = await import("../src/engines/registry.js");

const REFRESH = "[Gateway instructions changed for THIS conversation]";

// ── The engine fact ──────────────────────────────────────────────────────────────────────────
test("Claude Code declares that a resume keeps its first instructions; Codex declares it does not", () => {
  assert.equal(registry.resumeKeepsInstructions("claude"), true);
  assert.equal(registry.resumeKeepsInstructions("codex"), false);
  assert.equal(registry.resumeKeepsInstructions("agy"), false, "Antigravity declares nothing: never told");
  assert.equal(adapterFor("agy")?.resumeKeepsInstructions, undefined);
  // Every engine that runs Claude Code's CLI says so, and every engine of another CLI does not.
  for (const id of ENGINE_IDS) {
    const adapter = adapterFor(id) as Record<string, any>;
    if (adapter.cli === "claude") assert.equal(adapter.resumeKeepsInstructions, true, `${id} runs Claude Code`);
    else assert.notEqual(adapter.resumeKeepsInstructions, true, `${id} runs ${adapter.cli}`);
  }
});

test("a malformed resumeKeepsInstructions fact does not load", () => {
  const base = { ...(adapterFor("claude") as Record<string, unknown>) };
  assert.doesNotThrow(() => validateEngineAdapter({ ...base, resumeKeepsInstructions: false }));
  assert.throws(() => validateEngineAdapter({ ...base, resumeKeepsInstructions: "yes" }), /malformed resumeKeepsInstructions/);
});

// ── The decision, on a file ──────────────────────────────────────────────────────────────────
function folder(text: string) {
  const dir = tempDir("cg-instr-");
  const file = path.join(dir, "CLAUDE.md");
  writeFileSync(file, text);
  return { dir, file };
}
const plan = (file: string, over: Record<string, unknown> = {}) => instructions.planInstructionsRefresh({
  slug: "instr-unit", engine: "claude", file, session: { id: "s-1", fresh: false }, forkSourceSessionId: "", compact: false, ...over,
} as any);

test("a fresh session is told nothing and records the file it starts with", async () => {
  const { file } = folder("Auto: **on**\n");
  const fresh = await plan(file, { session: { id: "s-fresh", fresh: true } });
  assert.equal(fresh.preamble, "");
  assert.match(fresh.digest, /^sha256:[0-9a-f]{32}$/);
});

test("a resumed session is told the changed file once, and nothing while it is unchanged", async () => {
  const { file } = folder("- Auto: **on**\n");
  const first = await plan(file, { session: { id: "s-2", fresh: true } });
  instructions.recordInstructionsDigest("instr-unit", "s-2", first.digest);
  assert.equal((await plan(file, { session: { id: "s-2", fresh: false } })).preamble, "", "unchanged: nothing");
  writeFileSync(file, "- Auto: **off**\n");
  const changed = await plan(file, { session: { id: "s-2", fresh: false } });
  assert.ok(changed.preamble.startsWith(REFRESH));
  assert.match(changed.preamble, /BEGIN CURRENT GATEWAY INSTRUCTIONS -----\n- Auto: \*\*off\*\*\n----- END/);
  assert.ok(changed.preamble.includes(file), "names the file");
  assert.notEqual(changed.digest, first.digest);
  // Not recorded (the attempt failed): told again.
  assert.ok((await plan(file, { session: { id: "s-2", fresh: false } })).preamble.startsWith(REFRESH));
  instructions.recordInstructionsDigest("instr-unit", "s-2", changed.digest);
  assert.equal((await plan(file, { session: { id: "s-2", fresh: false } })).preamble, "", "recorded: not again");
});

test("a session with nothing recorded is told once; a fork is judged by its source", async () => {
  const { file } = folder("rules v1\n");
  assert.ok((await plan(file, { session: { id: "s-unknown", fresh: false } })).preamble.startsWith(REFRESH));
  const current = await plan(file, { session: { id: "s-src", fresh: true } });
  instructions.recordInstructionsDigest("instr-unit", "s-src", current.digest);
  assert.equal((await plan(file, { session: { id: "s-child", fresh: true }, forkSourceSessionId: "s-src" })).preamble, "");
  writeFileSync(file, "rules v2\n");
  assert.ok((await plan(file, { session: { id: "s-child", fresh: true }, forkSourceSessionId: "s-src" })).preamble.startsWith(REFRESH), "a fork inherits its source's first prompt");
});

test("above the cap the file is not inlined: the agent is told to read it now", async () => {
  const { file } = folder("x".repeat(instructions.INSTRUCTIONS_INLINE_MAX_BYTES + 1));
  const big = await plan(file, { session: { id: "s-big", fresh: false } });
  assert.equal(instructions.INSTRUCTIONS_INLINE_MAX_BYTES, 32 * 1024);
  assert.ok(big.preamble.startsWith(REFRESH));
  assert.doesNotMatch(big.preamble, /BEGIN CURRENT GATEWAY INSTRUCTIONS/);
  assert.match(big.preamble, /too long to repeat here \(32,769 bytes\)\. Before doing anything else, read that file now/);
  assert.ok(big.preamble.includes(`\`${file}\``));
  const { file: exact } = folder("y".repeat(instructions.INSTRUCTIONS_INLINE_MAX_BYTES));
  assert.match((await plan(exact, { session: { id: "s-exact", fresh: false } })).preamble, /BEGIN CURRENT GATEWAY INSTRUCTIONS/, "the cap itself is inlined");
});

test("Codex, /compact and an unreadable file are told nothing and record nothing", async () => {
  const { file } = folder("rules\n");
  assert.deepEqual(await plan(file, { engine: "codex" }), { preamble: "", digest: "" });
  assert.deepEqual(await plan(file, { compact: true }), { preamble: "", digest: "" });
  assert.deepEqual(await plan(path.join(path.dirname(file), "missing.md")), { preamble: "", digest: "" });
});

test("the gateway's own mirror link is followed; any other link is not", async () => {
  const { dir } = folder("project rules\n");
  writeFileSync(path.join(dir, "AGENTS.md"), "project rules\n");
  symlinkSync("AGENTS.md", path.join(dir, "MIRROR.md"));
  assert.match((await instructions.readInstructionsSnapshot(path.join(dir, "MIRROR.md"))).digest, /^sha256:/);
  const outside = folder("secret\n");
  symlinkSync(outside.file, path.join(dir, "OUT.md"));
  assert.equal((await instructions.readInstructionsSnapshot(path.join(dir, "OUT.md"))).digest, "");
});

// ── Mode and Auto, every attempt ─────────────────────────────────────────────────────────────
test("every attempt states Mode and Auto for THIS attempt", () => {
  assert.match(postureSwitchesNote("worker", false), /Mode for THIS attempt: \*\*worker\*\* — shell commands.*Auto for THIS attempt: \*\*off\*\* — tools outside the mode allowlist require approval\. These are this conversation's current switches; they supersede earlier turns/);
  assert.match(postureSwitchesNote("read", true), /Mode for THIS attempt: \*\*read\*\*.*Auto for THIS attempt: \*\*on\*\*/);
  assert.match(postureSwitchesNote(undefined, undefined), /Mode and Auto for this attempt are unknown/);
  const note = runtimeAccessPreamble({ backend: "host" }, { clean: true, allowNetwork: false, dangerouslySkip: false, mode: "admin", autoMode: true });
  const order = ["Mode for THIS attempt: **admin**", "Clean mode for this attempt", "Network policy for THIS attempt"].map((line) => note.indexOf(line));
  assert.ok(order.every((at) => at > 0) && order[0] < order[1] && order[1] < order[2], "beside the Clean and network lines");
});

// ── Through the run path ─────────────────────────────────────────────────────────────────────
const backend = createFakeRuntimeBackend();
(setRuntimeResolver as (resolver: unknown) => void)((slug: string, meta: any, options: any) => fakeTarget(backend, slug, meta, options));

async function conversation(name: string, engine: "claude" | "codex", meta: Record<string, unknown>) {
  const user = `U_INSTR_${name}`;
  const channelId = `C_INSTR_${name}`;
  await setUser(user, { name: `Instr ${name}`, approved: true });
  const entry = await upsertChannelEntry(channelId, { name: `instr-${name.toLowerCase()}`, type: "channel" });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "channel", engine, allowBash: true, autoMode: true, cleanMode: false, allowNetwork: false, ...meta });
  const threadKey = `88${name.length}.0${name.length}`;
  const turn = async (text: string, authorId = user) => {
    resetEngineCooldowns();
    captured.length = 0;
    const result = await runMessage({
      channelId, authorId, text, threadKey, origin: "slack_foreground", preferCold: true,
      onDelta: () => {}, onEvent: () => {}, signal: new AbortController().signal,
    }).catch((error: Error) => ({ error }));
    assert.ok(patched, "the capture seam was installed before the contract module loaded");
    assert.ok(captured.length >= 1, `an attempt ran for "${text}"`);
    return { result: result as Record<string, any>, context: captured[0] };
  };
  const set = async (patch: Record<string, unknown>) => saveChannelMeta(entry.slug, { ...(await getChannelMeta(entry.slug)), ...patch });
  return { entry, user, turn, set };
}

function settings() {
  saveSettings({ engineLicenses: [], engine: "claude", enginePool: "", engineFallback: false, engineEnabled: { claude: true, codex: true }, composioMode: "personal" });
}

for (const lean of [false, true]) {
  test(`Claude, Clean ${lean ? "on" : "off"}: a switch turned off mid-thread reaches the resumed session once`, async () => {
    settings();
    const { entry, turn, set } = await conversation(lean ? "LEAN" : "PLAIN", "claude", { cleanMode: lean });
    const first = await turn("reply ok");
    assert.equal(first.context.session.fresh, true);
    assert.ok(!String(first.context.prompt).includes(REFRESH), "a fresh session is told nothing");
    assert.match(String(first.context.prompt), /Auto for THIS attempt: \*\*on\*\*/);
    const file = first.context.runtime.instructionFile;
    assert.equal(file, path.join(first.context.cwd, "CLAUDE.md"));
    if (lean) assert.match(file, /clean-workspaces/, "a Clean turn's file is in its Clean workspace");
    assert.equal(instructions.recordedInstructionsDigest(entry.slug, first.context.session.id), (await instructions.readInstructionsSnapshot(file)).digest, "recorded at session start");

    await set({ autoMode: false });
    const second = await turn("what are the values of Mode, Auto, Clean and Network?");
    assert.equal(second.context.session.fresh, false, "precondition: the thread resumes its session");
    assert.equal(second.context.session.id, first.context.session.id);
    const prompt = String(second.context.prompt);
    assert.ok(prompt.includes(REFRESH), "the resumed session is told the instructions changed");
    assert.match(prompt, /BEGIN CURRENT GATEWAY INSTRUCTIONS -----\n<!-- GATEWAY-INSTRUCTIONS:START -->[\s\S]*- Auto: \*\*off\*\*[\s\S]*----- END CURRENT GATEWAY INSTRUCTIONS/);
    assert.match(prompt, new RegExp(`- Clean: \\*\\*${lean ? "on" : "off"}\\*\\*`));
    assert.match(prompt, /Auto for THIS attempt: \*\*off\*\*/);
    assert.ok(prompt.indexOf(REFRESH) < prompt.indexOf("[Gateway container access for THIS attempt]"), "the per-attempt facts come after it");

    const third = await turn("anything else?");
    assert.ok(!String(third.context.prompt).includes(REFRESH), "told once: not again after a completed turn");
  });
}

test("Claude: a channel rule added mid-thread is told; a failed turn carries it again", async () => {
  settings();
  const { turn } = await conversation("RULE", "claude", {});
  const first = await turn("reply ok");
  const file = first.context.runtime.instructionFile as string;
  writeFileSync(file, `${(await instructions.readInstructionsSnapshot(file)).text}\n- Always answer in French.\n`);
  // The rule is in the channel's section, below the managed block the turn rewrites.
  const failed = await turn("CLAUDE_STUB_FAIL_GENERIC please");
  assert.ok(failed.result.error || failed.result.engineError, "precondition: the turn failed");
  assert.equal(failed.context.session.fresh, false, "precondition: the failed turn resumed the thread's session");
  assert.equal(failed.context.session.id, first.context.session.id);
  assert.ok(String(failed.context.prompt).includes("- Always answer in French."));
  const retried = await turn("which rule did I add?");
  assert.equal(retried.context.session.id, first.context.session.id, "the same session, not a healed fresh one");
  assert.ok(String(retried.context.prompt).includes(REFRESH), "a failed turn did not record it: told again");
  assert.ok(String(retried.context.prompt).includes("- Always answer in French."));
  const after = await turn("thanks");
  assert.ok(!String(after.context.prompt).includes(REFRESH));
});

test("Codex: never told (it reads the file each turn), still given Mode and Auto", async () => {
  settings();
  const { entry, turn, set } = await conversation("CODEX", "codex", {});
  const first = await turn("reply ok");
  assert.match(String(first.context.prompt), /Auto for THIS attempt: \*\*on\*\*/);
  await set({ autoMode: false });
  const second = await turn("what are the values?");
  assert.ok(!String(second.context.prompt).includes(REFRESH));
  assert.match(String(second.context.prompt), /Auto for THIS attempt: \*\*off\*\*/);
  assert.equal(instructions.recordedInstructionsDigest(entry.slug, String(second.result.sessionId || "")), "", "nothing recorded for Codex");
});

for (const engine of ["codex", "claude"] as const) {
  test(`${engine}: a resumed session is told once when the same author's organization role changes`, async (t) => {
    settings();
    // Both built-in licenses can resume shared channel history across credential lanes.
    const resolve = (slug: string, meta: any, options: any) => fakeTarget(backend, slug, meta, options);
    (setRuntimeResolver as (resolver: unknown) => void)((...args: Parameters<typeof resolve>) => {
      const target = resolve(...args);
      return { ...target, container: { ...target.container, sharedHistory: true } };
    });
    t.after(() => (setRuntimeResolver as (resolver: unknown) => void)(resolve));
    const { turn, user } = await conversation(`ROLE_${engine}`, engine, { autoMode: false });
    const first = await turn("restart the gateway");
    const note = /The author's organization role changed/;
    assert.doesNotMatch(first.context.prompt, note);
    const restartListed = async (context: Captured) => {
      const claims = mintedCapabilityClaims(context.runtime.gatewayCapability);
      return (await toolListing(claims)).listed.includes("restart_gateway");
    };
    assert.equal(await restartListed(first.context), false);
    const resumed = async (admin: boolean, author = user) => {
      const { result, context } = await turn("restart the gateway", author);
      assert.equal(context.session.fresh, false);
      assert.equal(context.session.id, first.result.sessionId);
      assert.ok(!result.engineError && !result.error);
      assert.equal(await restartListed(context), admin);
      return String(context.prompt);
    };

    await setUser(user, { isAdmin: true });
    assert.match(await resumed(true), /The author's organization role changed[^\n]*now an organization admin/);
    assert.doesNotMatch(await resumed(true), note);
    await setUser(user, { isAdmin: false });
    assert.match(await resumed(false), /The author's organization role changed[^\n]*now a member/);
    assert.doesNotMatch(await resumed(false), note);

    const other = `${user}_OTHER`;
    await setUser(other, { approved: true, isAdmin: true });
    assert.doesNotMatch(await resumed(true, other), note, "a different author is not a promotion");
    assert.doesNotMatch(await resumed(false), note, "the original author's role stayed the same");
  });
}
