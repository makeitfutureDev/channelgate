import test from "node:test";
import assert from "node:assert/strict";
import { symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import express from "express";
import { ensureTestEnv, tempDir } from "./helpers.js";

ensureTestEnv();
const { transcribeGeminiFile } = await import("../src/gateway/gemini-transcription.ts");
const { mediaKind, selectTranscription } = await import("../src/gateway/media-transcription.ts");
const { transcriptionDirective } = await import("../src/config/transcription.ts");
const { prepareVoiceAttachments } = await import("../src/platforms/voice.js");
const { createSettingsRouter } = await import("../src/web/routes/settings.js");
const { saveSettings, settingsForApi } = await import("../src/config/settings.js");


const origin = "https://generativelanguage.googleapis.com";
const options = { apiKey: "test-transcription-credential", model: "gemini-helium", pollMs: 1 };

function geminiFixture({ text = "Bună ziua.", uploadOrigin = origin, httpError, onGenerate } = {}) {
  const calls = [];
  let generation;
  let bytes;
  async function fetchImpl(url, init) {
    calls.push([init.method || "GET", url]);
    assert.equal(init.redirect, "error");
    if (url === `${origin}/upload/v1beta/files`) {
      assert.equal(init.headers["x-goog-api-key"], options.apiKey);
      return new Response(null, { headers: { "x-goog-upload-url": `${uploadOrigin}/upload/v1beta/files?upload_id=test` } });
    }
    if (url === `${origin}/upload/v1beta/files?upload_id=test`) {
      assert.equal(init.headers["x-goog-api-key"], undefined);
      const chunks = [];
      for await (const chunk of init.body) chunks.push(chunk);
      bytes = Buffer.concat(chunks).toString();
      assert.equal(Number(init.headers["Content-Length"]), Buffer.byteLength(bytes));
      return Response.json({ file: { name: "files/test123", state: "PROCESSING" } });
    }
    if (url === `${origin}/v1beta/files/test123`) {
      if (init.method === "DELETE") return new Response(null);
      return Response.json({ state: "ACTIVE" });
    }
    if (url === `${origin}/v1beta/interactions`) {
      generation = JSON.parse(init.body);
      onGenerate?.(init);
      if (httpError) return Response.json({ error: "provider error detail" }, { status: httpError });
      const modelText = generation.input[1].type === "video"
        ? JSON.stringify({ transcript: text, visualObservations: "[00:00:00] A blue square fills the screen." })
        : text;
      return Response.json({ status: "completed", steps: [
        { type: "thought", content: [{ type: "text", text: "private reasoning" }] },
        { type: "model_output", content: [{ type: "text", text: modelText }] },
      ] });
    }
    assert.fail(`Unexpected Gemini call: ${url}`);
  }
  return { calls, fetchImpl, get generation() { return generation; }, get bytes() { return bytes; } };
}

test("cloud video streams a contained recording, polls, returns model text and deletes the upload", async () => {
  const root = tempDir("cg-gemini-video-");
  const source = path.join(root, "demo.mov");
  await writeFile(source, "fixture clip");
  const mock = geminiFixture();
  const result = await transcribeGeminiFile({ path: source, mimetype: "video/quicktime", video: true }, { ...options, root, fetchImpl: mock.fetchImpl });
  assert.deepEqual(result, { text: "Bună ziua.", visualContext: "[00:00:00] A blue square fills the screen." });
  const silent = geminiFixture({ text: "" });
  const visual = await transcribeGeminiFile({ path: source, video: true }, { ...options, root, fetchImpl: silent.fetchImpl });
  assert.equal(visual.text, "");
  assert.match(visual.visualContext, /blue square/);
  assert.equal(mock.bytes, "fixture clip");
  assert.equal(mock.generation.store, false);
  assert.equal(mock.generation.model, options.model);
  assert.deepEqual(mock.generation.input[1], { type: "video", mime_type: "video/mov", uri: `${origin}/v1beta/files/test123`, processing: "static" });
  assert.deepEqual(mock.generation.response_format.schema.required, ["transcript", "visualObservations"]);
  assert.deepEqual(mock.calls.map(([method]) => method), ["POST", "POST", "GET", "POST", "DELETE"]);
});

test("Gemini cleans failed and cancelled uploads and refuses a foreign upload URL or escaped file", async () => {
  const root = tempDir("cg-gemini-errors-");
  const source = path.join(root, "clip.mp3");
  await writeFile(source, "fixture clip");
  const file = { path: source };
  const failed = geminiFixture({ httpError: 429 });
  await assert.rejects(transcribeGeminiFile(file, { ...options, root, fetchImpl: failed.fetchImpl }), /HTTP 429.*quota/);
  assert.equal(failed.calls.at(-1)[0], "DELETE");
  const silent = geminiFixture({ text: "NO_SPEECH" });
  await assert.rejects(transcribeGeminiFile(file, { ...options, root, fetchImpl: silent.fetchImpl }), { code: "NO_SPEECH" });
  assert.equal(silent.calls.at(-1)[0], "DELETE");
  const controller = new AbortController();
  const cancelled = geminiFixture({ onGenerate: () => { controller.abort(); throw controller.signal.reason; } });
  await assert.rejects(transcribeGeminiFile(file, { ...options, root, signal: controller.signal, fetchImpl: cancelled.fetchImpl }), { name: "AbortError" });
  assert.equal(cancelled.calls.at(-1)[0], "DELETE");
  const foreign = geminiFixture({ uploadOrigin: "https://example.com" });
  await assert.rejects(transcribeGeminiFile(file, { ...options, root, fetchImpl: foreign.fetchImpl }), /invalid upload URL/);
  assert.equal(foreign.calls.length, 1);
  const link = path.join(root, "linked.mp3");
  await symlink(source, link);
  await assert.rejects(transcribeGeminiFile({ path: link }, { ...options, root, fetchImpl: async () => assert.fail("must not upload a symlink") }), /no longer available/);
});

test("settings and message overrides select one provider without exposing the key", async () => {
  const body = { transcriptionProvider: "cloud", transcriptionGeminiModel: options.model, transcriptionGeminiApiKey: options.apiKey };
  saveSettings(body);
  assert.equal(settingsForApi().hasTranscriptionGeminiApiKey, true);
  assert.equal(settingsForApi().transcriptionGeminiModel, options.model);
  assert.ok(!JSON.stringify(settingsForApi()).includes(options.apiKey));
  assert.deepEqual(transcriptionDirective("  :tlocal\nPlease use this"), { text: "Please use this", override: "local" });
  assert.deepEqual(transcriptionDirective("About :tcloud"), { text: "About :tcloud", override: "" });
  assert.equal(mediaKind({ name: "video.mp4", mimetype: "audio/mp4" }), "audio");
  assert.equal(mediaKind({ name: "video.mp4", mimetype: "application/octet-stream" }), "video");
  assert.match(selectTranscription().unavailable, /Allow network/);
  assert.match(selectTranscription({ allowNetwork: true, config: { provider: "cloud" } }).unavailable, /API key/);
  assert.equal(selectTranscription({ override: "local", localStatus: { ready: true } }).slackFallback, false);
  assert.equal(selectTranscription({ override: "cloud", allowNetwork: true }).unavailable, "");
});

test("the stable admin route saves and clears the write-only Gemini key", async (t) => {
  const app = express();
  app.use(express.json(), createSettingsRouter());
  const server = await new Promise((resolve) => {
    const running = app.listen(0, "127.0.0.1", () => resolve(running));
  });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/settings`;
  const send = (body) => fetch(url, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await send({ transcriptionProvider: "cloud", transcriptionGeminiModel: options.model, transcriptionGeminiApiKey: options.apiKey });
  assert.equal(result.status, 200);
  const saved = await result.json();
  assert.equal(saved.transcriptionProvider, "cloud");
  assert.equal(saved.transcriptionGeminiModel, options.model);
  assert.equal(saved.hasTranscriptionGeminiApiKey, true);
  assert.ok(!JSON.stringify(saved).includes(options.apiKey));
  assert.equal((await send({ transcriptionGeminiModel: "gemini-3.8-flash-tts" })).status, 400);
  const cleared = await send({ clearTranscriptionGeminiApiKey: true });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).hasTranscriptionGeminiApiKey, false);
  saveSettings({ transcriptionGeminiApiKey: options.apiKey });
});

test("portable intake uses an explicit cloud override, withholds raw audio and keeps video for frames", async (t) => {
  saveSettings({ transcriptionProvider: "local" });
  const root = tempDir("cg-gemini-portable-");
  const audio = path.join(root, "1-clip.mp3");
  const video = path.join(root, "2-demo.mp4");
  await Promise.all([writeFile(audio, "fixture audio"), writeFile(video, "fixture video")]);
  const mock = geminiFixture();
  t.mock.method(globalThis, "fetch", mock.fetchImpl);
  const removed = [];
  const message = {
    text: ":tcloud Quote the speech",
    attachments: [{ name: "clip.mp3", contentType: "audio/mpeg" }, { name: "demo.mp4", contentType: "video/mp4" }],
  };
  const result = await prepareVoiceAttachments(message, [audio, video], {
    allowNetwork: true, root, removeProcessed: async (file) => { removed.push(file.path); return true; },
  });
  assert.deepEqual(result.paths, [video]);
  assert.deepEqual([...result.videoPaths], [video]);
  assert.deepEqual(removed, [audio]);
  assert.deepEqual(result.transcripts.map((item) => item.name), ["clip.mp3", "demo.mp4"]);
  assert.match(result.text, /^Quote the speech/);
  assert.match(result.text, /\[Video speech transcript — demo.mp4\]/);
  assert.match(result.text, /\[Gemini visual observations — demo.mp4\]\n.*blue square/);
  assert.doesNotMatch(result.text, /:tcloud/);
  const forced = await prepareVoiceAttachments({ ...message, text: ":tlocal" }, [audio, video], { root, enabled: false });
  assert.match(forced.failureNotice, /Local transcription is disabled/);
  assert.equal(mock.calls.length, 10);
});
