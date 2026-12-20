// REC-301 end to end, for the two paths test/answerless-turn.test.js does not drive: a turn that
// fails AFTER a tool ran (and after part of its answer streamed) on a WARM Claude process, and the
// same on Codex, both through the real orchestrator (`runMessage`). Each is reported as an
// incomplete turn carrying its partial text, is never replayed automatically (one spawn, no
// takeover even with the harness switch on), and its spend is banked exactly once.
//
// The shared stubs cannot play either: the Claude stub reads its prompt from argv, while a warm
// process gets it on stdin, and the Codex stub has no "partial answer, a tool, then a failure"
// ending. Both are written below, in front of the shared stubs on PATH.
import path from "node:path";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import { ensureTestEnv, tempDir } from "./helpers.js";

type Row = Record<string, any>;
const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtureBin = path.join(projectRoot, "test", "fixtures");
ensureTestEnv();
const { useFakeRuntime } = await import("./runtime-fake.js");
const runtime = await useFakeRuntime() as unknown as { calls: { spawn: unknown[] } };
// A warm process is kept between turns only with a keep-alive; this file needs the warm path.
process.env.SESSION_KEEPALIVE = "60000";

const stubBin = tempDir("cg-incomplete-turn-bin-");
const spawnLog = path.join(stubBin, "spawns.log");
// A long-lived Claude: reads the user message from stdin (stream-json), streams part of an answer,
// runs a tool, then ends the turn with the CLI's error result — and stays alive, as the real
// process does. Every start is logged, so "no second spawn" is read from the processes themselves.
writeFileSync(path.join(stubBin, "claude"), `#!/bin/sh
echo "claude $*" >> "${spawnLog}"
case "$*" in *--input-format*) : ;; *) exec "${fixtureBin}/claude" "$@" ;; esac
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*)
      printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"I updated the first file and will check the second."}}}'
      printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_warm","name":"Bash","input":{}}}}'
      printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":1}}'
      printf '%s\\n' '{"type":"result","subtype":"error_during_execution","is_error":true,"session_id":"warm-stub-session","usage":{"input_tokens":900,"output_tokens":120},"total_cost_usd":0.02}'
      ;;
  esac
done
`);
chmodSync(path.join(stubBin, "claude"), 0o755);
// A Codex turn that streams part of its answer, runs a command, and then fails.
writeFileSync(path.join(stubBin, "codex"), `#!/bin/sh
case "$*" in *REC301_CODEX*)
  echo "codex $*" >> "${spawnLog}"
  printf '%s\\n' '{"type":"thread.started","thread_id":"codex-rec301-session"}'
  printf '%s\\n' '{"type":"item.completed","item":{"id":"msg_0","type":"agent_message","text":"I updated the first file and will check the second."}}'
  printf '%s\\n' '{"type":"item.started","item":{"id":"cmd_1","type":"command_execution","command":"sed -i s/a/b/ first.txt"}}'
  printf '%s\\n' '{"type":"item.completed","item":{"id":"cmd_1","type":"command_execution","command":"sed -i s/a/b/ first.txt","exit_code":0,"status":"completed"}}'
  printf '%s\\n' '{"type":"turn.failed","error":{"message":"stream disconnected before completion"},"usage":{"input_tokens":700,"output_tokens":90}}'
  exit 1 ;;
esac
exec "${fixtureBin}/codex" "$@"
`);
chmodSync(path.join(stubBin, "codex"), 0o755);
process.env.PATH = `${stubBin}${path.delimiter}${fixtureBin}${path.delimiter}${process.env.PATH || ""}`;

const { setUser, upsertChannelEntry, saveChannelMeta } = await import("../src/config/store.js");
const { saveSettings } = await import("../src/config/settings.js");
const { runMessage, resetEngineCooldowns } = await import("../src/gateway/run.js");
const { readUsage } = await import("../src/gateway/usage.js");
const { retirePooledMatching } = await import("../src/engines/session-pool.js");

const spawned = (harness: string) => (existsSync(spawnLog) ? readFileSync(spawnLog, "utf8") : "").split("\n").filter((line) => line.startsWith(`${harness} `));

async function conversation(channelId: string, engine: string) {
  resetEngineCooldowns();
  // The harness switch is ON: a replay-safe failure would move to the other harness, so "no
  // takeover" below is the turn's own verdict, not a switched-off fallback.
  saveSettings({ engine, engineFallback: true, engineFallbackMode: "auto", engineEnabled: { claude: true, codex: true }, composioMode: "personal", memoryReviewEvery: 0 });
  await setUser("U_REC301", { name: "Incomplete", approved: true, isAdmin: false });
  const entry = await upsertChannelEntry(channelId, { name: channelId, type: "im", isDM: true });
  await saveChannelMeta(entry.slug, { channelId, name: entry.name, type: "im", isDM: true, template: "custom", engine, cleanMode: true, allowNetwork: false });
  return entry;
}

// `sentence`: what the turn's error says. Claude's runner returns the CLI's verdict and the
// orchestrator words it (classify.ts assertCompletedTurn); Codex's runner rejects with the
// provider's own failure, flagged incomplete in its details (engines/codex.js codexCloseFailure).
function assertIncomplete(error: Row, engine: string, sentence: RegExp, outputTokens: number) {
  assert.match(error.message, sentence);
  assert.equal(error.details.incompleteTurn, true);
  assert.equal(error.details.replaySafe, false, "never replayed: a tool already ran");
  assert.equal(error.details.engine, engine);
  assert.ok(error.details.toolUseCount >= 1, "the tool that ran is counted");
  assert.equal(error.details.partialContent, "I updated the first file and will check the second.", "the partial text travels with the failure");
  assert.equal(error.details.usage.output_tokens, outputTokens);
  assert.equal(error.details.usageRecorded, true, "its spend was banked");
  assert.equal(error.fallbackTried, undefined, "no other harness was tried");
}

test("warm Claude: a turn that fails after a tool ran is incomplete with its partial text, spawned once and banked once", async () => {
  const channelId = "D_REC301_WARM";
  await conversation(channelId, "claude");
  const before = { spawn: runtime.calls.spawn.length, claude: spawned("claude").length, codex: spawned("codex").length };
  const streamed: string[] = [];
  const resolved: Row[] = [];
  await assert.rejects(runMessage({
    channelId, authorId: "U_REC301", text: "update both files", threadKey: "3010.100", origin: "slack_foreground",
    onDelta: (text: string) => { streamed.push(text); },
    onRuntimeResolved: (runtimeInfo: Row) => { resolved.push(runtimeInfo); },
  }), (error: Row) => {
    assertIncomplete(error, "claude", /^Claude did not finish this turn \(error_during_execution\)\. Reply here to continue in the same session and verify what already ran\.$/, 120);
    return true;
  });
  const claudeStarts = spawned("claude").slice(before.claude);
  assert.equal(claudeStarts.length, 1, "one Claude process, no second spawn");
  assert.match(claudeStarts[0], /--input-format stream-json/, "the turn ran on a warm process");
  assert.equal(spawned("codex").length - before.codex, 0, "no takeover by Codex");
  assert.equal(runtime.calls.spawn.length - before.spawn, 1, "the runtime started one engine process");
  assert.ok(resolved.every((info) => info.engine === "claude"), "never re-resolved to another harness");
  assert.ok(streamed.join("").includes("I updated the first file"), "the partial text streamed to the thread");
  const rows = await readUsage({ channelId }) as Row[];
  assert.equal(rows.length, 1, "exactly one usage row");
  assert.equal(rows[0].tokensOut, 120);
  await retirePooledMatching(() => true);
});

test("Codex: a turn that fails after a tool ran is incomplete with its partial text, spawned once and banked once", async () => {
  const channelId = "D_REC301_CODEX";
  await conversation(channelId, "codex");
  const before = { spawn: runtime.calls.spawn.length, claude: spawned("claude").length, codex: spawned("codex").length };
  await assert.rejects(runMessage({
    channelId, authorId: "U_REC301", text: "REC301_CODEX update both files", threadKey: "3010.200", origin: "slack_foreground", preferCold: true,
  }), (error: Row) => {
    assertIncomplete(error, "codex", /stream disconnected before completion/, 90);
    return true;
  });
  assert.equal(spawned("codex").length - before.codex, 1, "one Codex process, no automatic second attempt");
  assert.equal(spawned("claude").length - before.claude, 0, "no takeover by Claude");
  assert.equal(runtime.calls.spawn.length - before.spawn, 1, "the runtime started one engine process");
  const rows = await readUsage({ channelId }) as Row[];
  assert.equal(rows.length, 1, "exactly one usage row");
  assert.equal(rows[0].tokensOut, 90);
});
