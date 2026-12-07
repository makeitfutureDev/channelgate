// The `agy -p` argv and stdin message (src/engines/agy-args.ts): fresh, resumed, a model and the
// license's settings; the flags the gateway never passes; the one stdin event; the argv form's
// 120 KiB bound.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  AGY_ARGV_PROMPT_LIMIT, AGY_FORBIDDEN_FLAGS, AGY_IMAGE_BIN, AGY_STDIN_INLINE_LIMIT, AgyPromptTooLargeError,
  agyArgvPrompt, agyPromptNeedsFile, agySettings, agyStdinEvent, agyStdinMessage, buildAgyArgs,
} from "../src/engines/agy-args.ts";

const SETTINGS = `--settings=${JSON.stringify({ enableTerminalSandbox: false })}`;

test("a fresh turn: the image's binary, the stdin prompt form, stream-json out, inline settings", () => {
  assert.deepEqual(buildAgyArgs(), [AGY_IMAGE_BIN, "-p=", "--input-format", "stream-json", "--output-format", "stream-json", SETTINGS]);
});

test("the launcher prefix comes first; a resume names the conversation; a model is passed", () => {
  assert.deepEqual(buildAgyArgs({ launcher: ["cg-agy", "/a/run-home", "--"], model: "gemini-4-neon-high", conversationId: "conv-1" }), [
    "cg-agy", "/a/run-home", "--", AGY_IMAGE_BIN, "-p=", "--input-format", "stream-json", "--output-format", "stream-json",
    "--model=gemini-4-neon-high", "--conversation=conv-1", SETTINGS,
  ]);
  assert.deepEqual(buildAgyArgs({ bin: "/x/agy", model: "  ", conversationId: "" }).slice(0, 2), ["/x/agy", "-p="]);
});

test("the license's settings ride inline and the gateway's sandbox switch always wins", () => {
  const args = buildAgyArgs({ settings: { modelProvider: "gemini", enableTerminalSandbox: true } });
  assert.deepEqual(JSON.parse(args.at(-1)!.slice("--settings=".length)), { modelProvider: "gemini", enableTerminalSandbox: false });
  assert.deepEqual(agySettings(null), { enableTerminalSandbox: false });
});

test("never --sandbox, --mode or --dangerously-skip-permissions, whatever the input", () => {
  const inputs = [
    {}, { model: "--sandbox", conversationId: "--mode" }, { settings: { permissions: { allow: ["command(*)"] } } },
    { promptVia: "argv" as const, prompt: "--dangerously-skip-permissions" }, { launcher: ["cg-agy", "/h", "--"] },
  ];
  for (const input of inputs) {
    const args = buildAgyArgs(input);
    for (const flag of AGY_FORBIDDEN_FLAGS) assert.ok(!args.some((a) => a === flag || a.startsWith(`${flag}=`)), `${flag} in ${JSON.stringify(args)}`);
  }
  // A flag-shaped prompt in the argv form stays a prompt (contract.js argvSafePrompt).
  assert.ok(buildAgyArgs({ promptVia: "argv", prompt: "--dangerously-skip-permissions" }).includes("-p= --dangerously-skip-permissions"));
});

test("the stdin path writes one user event and closes stdin", async () => {
  const line = agyStdinEvent("say hi");
  assert.equal(line, `${JSON.stringify({ event: "user", message: { content: "say hi" } })}\n`);
  // What a reader of the pipe sees: exactly one event, then end of input.
  const child = spawn(process.execPath, ["-e", "let b='';process.stdin.on('data',c=>b+=c).on('end',()=>process.stdout.write(JSON.stringify(b.split('\\n').filter(Boolean).map(JSON.parse))))"], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stdin.end(line);
  await new Promise((resolve) => child.on("close", resolve));
  assert.deepEqual(JSON.parse(out), [{ event: "user", message: { content: "say hi" } }]);
});

test("a prompt above the inline stdin limit is handed over as a file the model is told to read", () => {
  const small = "a".repeat(AGY_STDIN_INLINE_LIMIT);
  assert.equal(agyPromptNeedsFile(small), false);
  assert.equal(agyStdinMessage(small), small);
  const big = "a".repeat(200 * 1024);
  assert.equal(agyPromptNeedsFile(big), true);
  const message = agyStdinMessage(big, "/art/tmp/agy-1/message.md");
  assert.match(message, /saved in the file \/art\/tmp\/agy-1\/message\.md\. Read that whole file first/);
  assert.match(message, /\(200 KiB\)/);
  assert.ok(Buffer.byteLength(agyStdinEvent(message)) < 1024);
});

test("the argv fallback refuses more than 120 KiB with the named error", () => {
  assert.equal(agyArgvPrompt("a".repeat(AGY_ARGV_PROMPT_LIMIT)).length, AGY_ARGV_PROMPT_LIMIT);
  assert.throws(() => agyArgvPrompt("a".repeat(AGY_ARGV_PROMPT_LIMIT + 1)), (error: any) => {
    assert.ok(error instanceof AgyPromptTooLargeError);
    assert.equal(error.message, "This message and its context are too large for Antigravity (121 KiB > 120 KiB)");
    assert.equal(error.details.replaySafe, true);
    return true;
  });
  assert.throws(() => buildAgyArgs({ promptVia: "argv", prompt: "é".repeat(70 * 1024) }), /too large for Antigravity \(140 KiB > 120 KiB\)/);
});
