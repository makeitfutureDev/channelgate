// The attachment note every surface hands the engine (src/gateway/attachment-note.ts), and its video
// hint: an attached video must point the engine at the gateway-usage skill's built-in analyzer, on
// Slack, Microsoft Teams, Google Chat and the HTTP run API alike, while the long-standing wording for
// images and other files stays exactly as it was.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const { attachmentNote, isVideoAttachment, videoAttachmentHint } = await import("../src/gateway/attachment-note.ts");
const { buildTextForRun } = await import("../src/gateway/api-runs.js");
const { makeInbound } = await import("../src/platforms/inbound.js");
const { createIngest } = await import("../src/platforms/ingest.js");
const { setUser } = await import("../src/config/store.js");
const { googleChatAdapter } = await import("../src/platforms/googlechat.js");
const { teamsAdapter } = await import("../src/platforms/msteams.js");

const VIDEO_HINT = /follow the gateway-usage skill's references\/video-understanding\.md and run its built-in analyzer, `python3 \.claude\/skills\/gateway-usage\/scripts\/analyze_video\.py VIDEO_PATH --output-dir OUTPUT_DIR`/;
const NO_INSTALL = /Do not install your own tools \(pip, Whisper, ffmpeg\) or Read the video file itself\./;

test("a video/mp4 attachment gets the built-in analyzer hint", () => {
  const note = attachmentNote([{ path: "/w/uploads/t/screen-recording", mimetype: "video/mp4" }]);
  assert.match(note, VIDEO_HINT);
  assert.match(note, NO_INSTALL);
  assert.match(note, /^\n\n\[The user attached 1 file\(s\), saved locally\. Use your Read tool to view them — images render visually:\n- \/w\/uploads\/t\/screen-recording \(video\/mp4\)\nThe attached video cannot be understood/);
  assert.ok(note.endsWith("\n]"));
});

test("a .mov is recognized by its extension when no type was declared, in any case", () => {
  assert.equal(isVideoAttachment({ path: "/w/uploads/t/1-Demo.MOV" }), true);
  assert.equal(isVideoAttachment({ path: "/w/uploads/t/1-file", name: "clip.mov", mimetype: "application/octet-stream" }), true);
  for (const ext of [".mp4", ".m4v", ".webm", ".mkv", ".avi"]) assert.equal(isVideoAttachment({ path: `/x/a${ext}` }), true, ext);
  assert.match(attachmentNote([{ path: "/w/uploads/t/1-Demo.MOV" }]), VIDEO_HINT);
  assert.match(videoAttachmentHint([{ path: "/a.mov" }, { path: "/b.webm" }, { path: "/c.png" }]), /^The 2 attached videos /);
});

test("images, PDFs and other files get no video hint and keep the exact existing wording", () => {
  const files = [
    { path: "/w/uploads/t/shot.png", mimetype: "image/png" },
    { path: "/w/uploads/t/report.pdf", mimetype: "application/pdf" },
    { path: "/w/uploads/t/notes.txt" },
  ];
  for (const file of files) assert.equal(isVideoAttachment(file), false, file.path);
  assert.equal(
    attachmentNote(files),
    "\n\n[The user attached 3 file(s), saved locally. Use your Read tool to view them — images render visually:\n" +
      "- /w/uploads/t/shot.png (image/png)\n- /w/uploads/t/report.pdf (application/pdf)\n- /w/uploads/t/notes.txt\n]",
  );
  assert.equal(attachmentNote([]), "");
  assert.equal(attachmentNote(null), "");
  assert.equal(videoAttachmentHint(files), "");
});

test("the run API note keeps its singular caller wording and gains the hint for a video", () => {
  const image = buildTextForRun({ msg: "look", authorId: "U1", attachmentPath: "/w/uploads/api/photo.jpg" });
  assert.ok(image.endsWith(
    "look\n\n[The caller attached a file, saved locally. Use your Read tool to view it — images render visually:\n- /w/uploads/api/photo.jpg\n]",
  ), image);
  assert.doesNotMatch(image, /video-understanding/);
  const video = buildTextForRun({ msg: "", authorId: "U1", attachmentPath: "/w/uploads/api/demo.mp4" });
  assert.match(video, /Please look at the attached file and respond\.\n\n\[The caller attached a file, saved locally\./);
  assert.match(video, VIDEO_HINT);
});

test("the Slack pipeline builds its attachment note through the shared helper", async () => {
  // The attachment stage of the Slack pipeline lives in src/slack/turn/attachments.ts.
  const source = await readFile(new URL("../src/slack/turn/attachments.ts", import.meta.url), "utf8");
  const pipeline = await readFile(new URL("../src/slack/message-pipeline.js", import.meta.url), "utf8");
  assert.match(source, /import \{ attachmentNote \} from "\.\.\/\.\.\/gateway\/attachment-note\.ts";/);
  assert.match(source, /note \+= attachmentNote\(ordinary\);/);
  assert.match(pipeline, /prepareAttachments\(turn\) \{\s*return prepareSlackAttachments\(turn\);/);
  for (const text of [source, pipeline]) {
    assert.doesNotMatch(text, /saved locally\. Use your Read tool/, "no second copy of the wording in the Slack pipeline");
  }
});

// Microsoft Teams and Google Chat share src/platforms/conversation-turn.ts: the saved files must be
// named in the engine prompt there too (before this, only Codex saw an image, through -i).
type PostPayload = { conversationId?: string; threadKey?: string; text?: string };
type RunArgs = { text: string; attachments: string[] };
const surfaces: Array<[string, { capabilities: unknown }, string]> = [
  ["googlechat", googleChatAdapter, "spaces/ATTNOTE1"],
  ["msteams", teamsAdapter, "19:attnote@thread.tacv2"],
];
for (const [platform, adapter, conversationId] of surfaces) {
  test(`${platform}: attached files reach the engine prompt with the video hint`, async () => {
    const userId = platform === "googlechat" ? "attnote@example.com" : "29:attnote";
    await setUser(userId, { name: "Att Note", approved: true });
    const posted: PostPayload[] = [];
    const connector = {
      platform,
      capabilities: adapter.capabilities,
      async post(payload: PostPayload) { posted.push(payload); return { messageId: `m${posted.length}`, conversationId: payload.conversationId, threadKey: payload.threadKey || "" }; },
      async edit() {},
      async directory() { return { map: new Map(), maxWords: 1 }; },
    };
    const seen: RunArgs[] = [];
    // Options and inbound fields go through variables, as in message-flow.test.ts: the JS modules'
    // destructured defaults infer narrower parameter types than the shapes they actually accept.
    const options = { connector, run: async (args: { text: string; attachments?: string[] }) => { seen.push(args as RunArgs); return { content: "ok", engine: "claude" }; }, log: { ...console, info: () => {}, warn: () => {} } };
    const ingest = createIngest(options);
    // Spread over makeInbound's result: its JS default (`attachments = []`) infers as never[].
    const fields = { platform, conversationId, kind: "channel", userId, userName: "Att Note", text: "what happens here?", mentionsBot: true };
    const message = {
      ...makeInbound(fields),
      attachments: [
        { name: "demo.mp4", contentType: "video/mp4", download: async () => Buffer.from("VIDEO") },
        { name: "shot.png", contentType: "image/png", download: async () => Buffer.from("PNG") },
      ],
    };
    const result = await ingest(message);
    assert.equal(result.result?.content, "ok", JSON.stringify(result));
    const { text, attachments } = seen[0];
    assert.equal(attachments.length, 2);
    assert.match(text, /^what happens here\?/);
    assert.match(text, /\n\n\[The user attached 2 file\(s\), saved locally\. Use your Read tool to view them — images render visually:\n/);
    for (const file of attachments) assert.ok(text.includes(`- ${file}`), `${file} is named in the prompt`);
    assert.match(text, /1-demo\.mp4 \(video\/mp4\)/);
    assert.match(text, /2-shot\.png \(image\/png\)/);
    assert.match(text, /analyze_video\.py VIDEO_PATH --output-dir OUTPUT_DIR --skip-transcription/);
  });
}
