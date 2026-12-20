import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The turn path lives in slack/message-pipeline.js, its attachment stage (downloads and voice) in
// slack/turn/attachments.ts and its queue stage in slack/turn/queue.ts; the reaction handler that
// calls processMessageEvent is slack/handlers/reactions.ts.
const pipeline = readFileSync(new URL("../src/slack/message-pipeline.js", import.meta.url), "utf8");
const queue = readFileSync(new URL("../src/slack/turn/queue.ts", import.meta.url), "utf8");
const source = readFileSync(new URL("../src/slack/turn/attachments.ts", import.meta.url), "utf8");
const appSource = readFileSync(new URL("../src/slack/handlers/reactions.ts", import.meta.url), "utf8");

test("robot-face reactions reuse message files and explicitly bypass the mention gate", () => {
  assert.match(appSource, /const synthetic = \{[\s\S]*user: event\.user[\s\S]*files: msg\.files[\s\S]*\};/);
  assert.match(appSource, /processMessageEvent\(synthetic, client, \{ botUserId, teamId, bypassMention: true,\s*reactionId: event\.event_ts/);
});

test("audio prompt composition occurs before durable active-run persistence", () => {
  assert.match(source, /const audio = files\.filter\(isAudioFile\)[\s\S]*resolveAudioTranscripts\([\s\S]*composeVoicePrompt\(/);
  // The attachment stage runs before the thread queue, and the queue stage records the durable row.
  assert.match(pipeline, /prepareForQueue: \(\) => slackMessages\.prepareAttachments\(turn\),\s*withQueue:/);
  assert.match(pipeline, /prepareAttachments\(turn\) \{\s*return prepareSlackAttachments\(turn\);/);
  assert.match(pipeline, /withQueue: withSlackQueue,/);
  assert.match(queue, /export async function withSlackQueue<Result>\([\s\S]*input: SlackQueueInput[\s\S]*const \{ promptForClaude, attachmentPaths, provenance \} = input;[\s\S]*recordActiveRun\(runId/);
  assert.match(source, /const ordinaryFiles = files\.filter\(\(file\) => !isAudioFile\(file\)\)/);
});

test("voice-only transcription failure exits before starting an engine", () => {
  assert.match(source, /if \(!voice\.transcripts\.length && !prompt\.trim\(\)\) \{[\s\S]*chat\.postMessage[\s\S]*return handledMessage\(\);/);
  assert.match(source, /Generate transcript/);
  assert.match(source, /react 🤖/);
});

test("runtime setting drives local-first resolution and raw audio is not an engine attachment", () => {
  // Local-first only when Whisper is on AND installed; "on" alone no longer counts.
  assert.match(source, /const whisper = whisperStatus\(\);\s*const localEnabled = whisper\.ready;/);
  // Resolved per group of the audio set: the requester's own clips, and a clip another person
  // shared earlier in the thread apart, so its transcript is labelled as theirs.
  assert.match(source, /for \(const file of audio\) \{/);
  assert.match(source, /resolveAudioTranscripts\(group\.files, \{\s*localEnabled,/);
  assert.match(source, /downloadLocal: async \(file(?:: \w+)?\) =>/);
  assert.match(source, /attachmentPaths = ordinary\.map\(\(s\) => s\.path\)/);
  assert.doesNotMatch(source, /attachmentPaths\s*=\s*audio/);
});
