// A cold turn's prompt is one command-line argument for Claude Code (`claude -p <text>`) and Codex
// (`codex exec … <text>`). Linux refuses one argument over 131,071 bytes (E2BIG), so a prompt above
// the gateway's argv limit is handed over on stdin instead (src/engines/prompt-handover.ts).
// What must hold:
//   - under the limit the argv is byte-for-byte what it always was, and stdin stays ignored;
//   - over it the prompt is on no argument (Claude: `-p` alone; Codex: `-`, before any `-i`), the
//     spawn pipes stdin, and the whole text — multi-byte included — is written there and closed;
//   - the limit is counted in UTF-8 bytes, not characters;
//   - the flag-safety rule (contract.js argvSafePrompt) holds on both paths.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { ensureTestEnv, tempDir } from "./helpers.js";
import { createFakeRuntime } from "./fixtures/fake-runtime-backend.js";

ensureTestEnv();
const { ARGV_PROMPT_LIMIT_BYTES, deliverPromptStdin, promptHandover, promptStdio } = await import("../src/engines/prompt-handover.ts");
const { argvSafePrompt } = await import("../src/engines/contract.js");
const { buildClaudeArgs, runClaude } = await import("../src/engines/claude.js");
const { buildCodexArgs, runCodex } = await import("../src/engines/codex.js");
const { codexPromptHandover } = await import("../src/engines/codex-args.ts");
const { withoutNodeRuntimeNoise } = await import("../src/engines/codex-events.ts");
const { workspaceRoot } = await import("../src/config/paths.js");
const { allowedFsRoot } = await import("../src/web/security.js");

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
// 2-byte and 4-byte characters: a prompt under the limit in characters and over it in bytes.
const MULTIBYTE = "Grüße 👋 — ";
const oversized = () => {
  let text = "";
  while (bytes(text) <= ARGV_PROMPT_LIMIT_BYTES + 4096) text += MULTIBYTE;
  return `${text}end of the message`;
};

test("the argv limit is below the kernel's single-argument limit, which a larger argument exceeds", () => {
  assert.ok(ARGV_PROMPT_LIMIT_BYTES < 131_071);
  assert.equal(spawnSync("true", ["x".repeat(ARGV_PROMPT_LIMIT_BYTES)]).error, undefined, "an argument at the limit starts");
  assert.equal((spawnSync("true", ["x".repeat(140_000)]).error as NodeJS.ErrnoException | undefined)?.code, "E2BIG", "the failure this avoids");
});

test("a prompt up to the limit rides argv exactly as argvSafePrompt makes it; above it, stdin", () => {
  for (const prompt of ["", "check schedules", "  padded  ", "--help me", "-", "x".repeat(ARGV_PROMPT_LIMIT_BYTES)]) {
    assert.deepEqual(promptHandover(prompt), { argv: argvSafePrompt(prompt), stdin: null }, JSON.stringify(prompt.slice(0, 20)));
  }
  const over = "x".repeat(ARGV_PROMPT_LIMIT_BYTES + 1);
  assert.deepEqual(promptHandover(over), { argv: null, stdin: over });
  // Counted in bytes: fewer characters than the limit, more bytes.
  const wide = "é".repeat(ARGV_PROMPT_LIMIT_BYTES / 2 + 1);
  assert.ok(wide.length < ARGV_PROMPT_LIMIT_BYTES);
  assert.equal(promptHandover(wide).argv, null);
  // The flag-safety rule on the stdin path too: the same text the argv path would carry.
  const flagShaped = `--file=/etc/passwd ${"y".repeat(ARGV_PROMPT_LIMIT_BYTES)}`;
  assert.equal(promptHandover(flagShaped).stdin, ` ${flagShaped}`);
  assert.deepEqual(promptStdio(promptHandover("hi")), ["ignore", "pipe", "pipe"]);
  assert.deepEqual(promptStdio(promptHandover(over)), ["pipe", "pipe", "pipe"]);
});

test("Claude: argv unchanged under the limit; above it `-p` alone and no argument carries the prompt", () => {
  const base = { sessionId: "11111111-2222-3333-4444-555555555555", isNewSession: true, settingsFile: "/s.json", mcpConfig: "/m.json", strictMcp: true, dangerouslySkip: false, model: "", effort: "", permissionPromptTool: "" };
  const small = buildClaudeArgs({ ...base, prompt: "--help me" });
  assert.deepEqual(small.slice(0, 3), ["-p", " --help me", "--output-format"]);
  const text = oversized();
  const big = buildClaudeArgs({ ...base, prompt: text });
  assert.deepEqual(big.slice(0, 2), ["-p", "--output-format"]);
  assert.deepEqual(big, small.filter((arg, index) => index !== 1), "only the prompt argument is gone");
  assert.ok(big.every((arg) => bytes(arg) <= ARGV_PROMPT_LIMIT_BYTES));
  // A resume carries no prompt argument either.
  const resumed = buildClaudeArgs({ ...base, isNewSession: false, prompt: text });
  assert.ok(resumed.includes("-r") && !resumed.some((arg) => arg.includes("end of the message")));
});

const codexBase = () => {
  const target = createFakeRuntime().target();
  return {
    sessionId: "thread-1", isNewSession: true, cwd: target.cwd, outFile: `${target.artifactDir}/tmp/out.txt`,
    gatewayFsRoot: allowedFsRoot(), gatewayWorkspaceRoot: workspaceRoot(), target,
  };
};

test("Codex: argv unchanged under the limit; above it `-` takes the prompt's place, before the image flags", () => {
  const base = codexBase();
  const attachments = ["/w/uploads/a.png", "/w/uploads/b.txt"];
  const small = buildCodexArgs({ ...base, prompt: "look at this", attachments });
  const text = oversized();
  const big = buildCodexArgs({ ...base, prompt: text, attachments });
  const at = small.indexOf("look at this");
  assert.ok(at > 0 && small[at + 1] === "-i");
  assert.deepEqual(big, [...small.slice(0, at), "-", ...small.slice(at + 1)], "only the prompt argument changed");
  assert.ok(big.every((arg) => bytes(arg) <= ARGV_PROMPT_LIMIT_BYTES));
  // resume and fork take the same positional (`exec resume <id> -`, `exec fork <id> -`).
  for (const session of [{ isNewSession: false, sessionId: "019a-thread" }, { forkSourceSessionId: "019a-source" }]) {
    const args = buildCodexArgs({ ...base, ...session, prompt: text });
    assert.equal(args.at(-1), "-");
    assert.ok(args.includes("resume") || args.includes("fork"));
  }
  // The decision covers the whole prompt: skill catalogs can push a short message over the limit.
  const skills = [{ name: "big", description: "d".repeat(ARGV_PROMPT_LIMIT_BYTES), path: "/s/SKILL.md" }];
  assert.equal(buildCodexArgs({ ...base, prompt: "short", personalSkills: skills }).at(-1), "-");
  const handover = codexPromptHandover({ prompt: "short", personalSkills: skills });
  assert.ok(handover.stdin?.startsWith("[Current personal skill grants") && handover.stdin.endsWith("short"));
  assert.equal(buildCodexArgs({ ...base, prompt: "short", personalSkills: skills, clean: true }).at(-1), "short", "Clean carries no catalog");
});

// A fake runtime child whose stdin the test reads back.
function readAll(stream: PassThrough): Promise<{ text: string; ended: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => resolve({ text: Buffer.concat(chunks).toString("utf8"), ended: true }));
  });
}

async function coldClaude(prompt: string) {
  const specs: { args: string[]; stdio: unknown }[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const received = readAll(child.stdin);
  const target = { backend: "test", runtime: { capabilities: {}, spawn(_target: unknown, spec: { args: string[]; stdio: unknown }) {
    specs.push(spec);
    setTimeout(() => {
      child.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK", session_id: "s-1" })}\n`);
      child.stdin.end(); // idempotent once the runner ended it; ends the reader when it did not
      child.emit("close", 0, null);
    }, 20);
    return child;
  } } };
  const result = await runClaude({ cwd: process.cwd(), prompt, sessionId: "s-1", isNewSession: true, target: target as never, timeoutMs: 5_000 });
  return { result, spec: specs[0], stdin: await received };
}

test("runClaude: a large prompt is piped whole and stdin closed; a small one leaves stdin ignored", async () => {
  const text = oversized();
  const big = await coldClaude(text);
  assert.equal(big.result.content, "OK");
  assert.deepEqual(big.spec.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(big.stdin.text, argvSafePrompt(text));
  assert.ok(!big.spec.args.some((arg) => arg.includes("end of the message")));
  const small = await coldClaude("Apply and verify the update.");
  assert.deepEqual(small.spec.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(small.stdin.text, "", "nothing written for a prompt on argv");
  assert.equal(small.spec.args[1], "Apply and verify the update.");
});

async function coldCodex(prompt: string) {
  const runtime = createFakeRuntime();
  const artifactDir = tempDir("cg-prompt-handover-");
  const target = runtime.target({ artifactDir });
  const pending = runCodex({ cwd: artifactDir, prompt, sessionId: "", isNewSession: true, clean: true, target, artifactDir, timeoutMs: 60_000 });
  for (let attempt = 0; !runtime.spawns.length && attempt < 200; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
  const spec = runtime.spawns[0];
  const child = runtime.children[0];
  const received = readAll(child.stdin);
  if (spec.stdio[0] !== "pipe") child.stdin.end();
  await writeFile(spec.args[spec.args.indexOf("-o") + 1], "OK");
  child.stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "handover-fixture" })}\n`);
  child.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
  child.emit("close", 0, null);
  return { result: await pending, spec, stdin: await received };
}

test("runCodex: a large prompt is piped whole and stdin closed; a small one leaves stdin ignored", async () => {
  const text = oversized();
  const big = await coldCodex(text);
  assert.equal(big.result.content, "OK");
  assert.deepEqual(big.spec.stdio, ["pipe", "pipe", "pipe"]);
  assert.equal(big.spec.args.at(-1), "-");
  assert.equal(big.stdin.text, argvSafePrompt(text));
  const small = await coldCodex("synthetic small prompt");
  assert.deepEqual(small.spec.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(small.spec.args.at(-1), "synthetic small prompt");
  assert.equal(small.stdin.text, "");
});

test("deliverPromptStdin hands a real process the whole text through a pipe", async () => {
  const text = argvSafePrompt(`${oversized()}${"z".repeat(600_000)}`); // several pipe buffers' worth
  const handover = promptHandover(text);
  const child = spawn(process.execPath, ["-e", "const h=require('node:crypto').createHash('sha256');process.stdin.on('data',(c)=>h.update(c));process.stdin.on('end',()=>process.stdout.write(h.digest('hex')))"], { stdio: promptStdio(handover) });
  let out = "";
  child.stdout?.on("data", (chunk) => { out += chunk; });
  deliverPromptStdin(child, handover);
  await new Promise((resolve) => child.on("close", resolve));
  assert.equal(out, createHash("sha256").update(text, "utf8").digest("hex"));
  // No stdin (a runtime's error child) and a prompt on argv are both no-ops.
  deliverPromptStdin({ stdin: null }, handover);
  deliverPromptStdin(child, promptHandover("small"));
});

test("Codex's stdin notice is not read as a turn's cause", () => {
  assert.equal(withoutNodeRuntimeNoise("Reading prompt from stdin...\nKilled"), "Killed");
});
