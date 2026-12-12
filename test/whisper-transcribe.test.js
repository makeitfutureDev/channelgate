import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { ensureTestEnv } from "./helpers.js";

// The transcriber's scratch folder lives in the runtime root's run-tmp: pin it to a scratch root.
ensureTestEnv();
const {
  MAX_TRANSCRIPT_CHARS,
  composeVoicePrompt,
  isAudioFile,
  isSlackTranscriptUrl,
  parseWebVtt,
  resolveAudioTranscripts,
  runProcess,
  transcribeAudioFile,
  transcribeAudioFiles,
  transcribeSlackAudioFiles,
} = await import("../src/gateway/transcribe.js");

test("bounded process runner terminates commands that exceed their timeout", async () => {
  await assert.rejects(
    () => runProcess(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeout: 25 }),
    /timed out/i,
  );
});

test("voice subprocess failures explain the outcome without exposing a numeric process code", async () => {
  await assert.rejects(
    () => runProcess(process.execPath, ["-e", "process.stderr.write('bad input'); process.exit(2)"], { timeout: 1_000 }),
    (error) => {
      assert.match(error.message, /failed because it rejected its input or options/i);
      assert.match(error.message, /bad input/);
      assert.doesNotMatch(error.message, /exit code|exit 2|code 2/i);
      return true;
    },
  );
});

test("detects Slack audio MIME types and conservative voice extensions", () => {
  assert.equal(isAudioFile({ mimetype: "audio/mp4", name: "voice.m4a" }), true);
  assert.equal(isAudioFile({ mimetype: "application/octet-stream", name: "memo.OPUS" }), true);
  assert.equal(isAudioFile({ mimetype: "video/mp4", name: "clip.mp4" }), false);
  assert.equal(isAudioFile({ mimetype: "application/pdf", name: "voice.pdf" }), false);
});

test("voice-only uses the transcript directly; typed text clearly delimits voice content", () => {
  assert.equal(
    composeVoicePrompt({ text: "", transcripts: [{ name: "voice.m4a", text: "Open the report." }], failed: [] }),
    "Open the report.",
  );
  assert.equal(
    composeVoicePrompt({ text: "Summarize this", transcripts: [{ name: "voice.m4a", text: "spoken words" }], failed: [] }),
    "Summarize this\n\n[Voice transcript — voice.m4a]\nspoken words\n[/Voice transcript]",
  );
});

test("multiple transcripts retain Slack order and failures are explicit", () => {
  assert.equal(
    composeVoicePrompt({
      text: "",
      transcripts: [
        { name: "one.m4a", text: "first" },
        { name: "two.ogg", text: "second" },
      ],
      failed: [{ name: "bad.mp3", reason: "no speech detected" }],
    }),
    "[Voice transcript — one.m4a]\nfirst\n[/Voice transcript]\n\n" +
      "[Voice transcript — two.ogg]\nsecond\n[/Voice transcript]\n\n" +
      "[Voice transcription failed — bad.mp3: no speech detected]",
  );
});

test("transcription uses argv arrays, truncates output, and cleans temporary audio", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "voice; $(touch nope).m4a");
  await writeFile(source, "audio");
  const calls = [];
  const runner = async (command, args) => {
    calls.push({ command, args });
    if (command === "/usr/bin/ffmpeg-test") await writeFile(args.at(-1), "wav");
    return { stdout: command === "/usr/bin/whisper-test" ? `  ${"word ".repeat(MAX_TRANSCRIPT_CHARS)}  ` : "", stderr: "[Parsed_volumedetect_0 @ 0x123] max_volume: -12.0 dB" };
  };

  const transcript = await transcribeAudioFile(source, {
    runner,
    ffmpegPath: "/usr/bin/ffmpeg-test",
    cliPath: "/usr/bin/whisper-test",
    modelPath: "/models/large.bin",
  });

  assert.equal(calls.length, 2);
  // ffmpeg reads the descriptor the daemon opened (fd 3), never the path beneath the work folder.
  assert.equal(calls[0].args.includes("/proc/self/fd/3"), true);
  assert.equal(calls[0].args.some((arg) => arg.includes("touch nope")), false);
  assert.deepEqual(calls[1].args.slice(0, 2), ["-m", "/models/large.bin"]);
  // whisper-cli defaults to English; a Romanian clip must stay Romanian, never be translated.
  assert.deepEqual(calls[1].args.slice(2, 4), ["-l", "auto"]);
  assert.equal(calls[1].args.includes("-tr"), false);
  assert.equal(calls[1].args.includes("--translate"), false);
  assert.match(transcript, /\[transcript truncated\]$/);
  assert.ok(transcript.length <= MAX_TRANSCRIPT_CHARS + 30);
  assert.deepEqual((await readdir(dir)).sort(), [path.basename(source)]);
});

test("empty Whisper output is a bounded failure", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-empty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "silence.wav");
  await writeFile(source, "audio");
  const runner = async (_command, args) => {
    if (args.includes("-ar")) await writeFile(args.at(-1), "wav");
    return { stdout: "  \n", stderr: "[Parsed_volumedetect_0 @ 0x123] max_volume: -12.0 dB" };
  };
  await assert.rejects(() => transcribeAudioFile(source, { runner, ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model" }), /no speech/i);
});

test("audio batches serialize the daemon-wide Whisper work and preserve failures", async () => {
  let active = 0;
  let maxActive = 0;
  const transcribe = async (filePath) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (filePath.includes("bad")) throw new Error("x".repeat(1000));
    return path.basename(filePath);
  };
  const [one, two] = await Promise.all([
    transcribeAudioFiles([{ name: "a.m4a", path: "/tmp/a.m4a" }, { name: "bad.m4a", path: "/tmp/bad.m4a" }], { transcribe }),
    transcribeAudioFiles([{ name: "b.ogg", path: "/tmp/b.ogg" }], { transcribe }),
  ]);
  assert.equal(maxActive, 1);
  assert.deepEqual(one.transcripts, [{ name: "a.m4a", text: "a.m4a" }]);
  assert.equal(one.failed[0].name, "bad.m4a");
  assert.ok(one.failed[0].reason.length <= 240);
  assert.deepEqual(two.transcripts, [{ name: "b.ogg", text: "b.ogg" }]);
});

test("completed local audio is cleaned while failed processing keeps its source for retry", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const good = path.join(dir, "good.wav");
  const bad = path.join(dir, "bad.wav");
  await writeFile(good, "good audio");
  await writeFile(bad, "bad audio");

  const result = await transcribeAudioFiles([
    { name: "good.wav", path: good },
    { name: "bad.wav", path: bad },
  ], {
    transcribe: async (filePath) => {
      if (filePath === bad) throw new Error("decode failed");
      return "spoken text";
    },
    removeProcessed: async (file) => {
      await rm(file.path);
      return true;
    },
  });

  assert.deepEqual(result.transcripts, [{ name: "good.wav", text: "spoken text" }]);
  assert.equal(result.failed[0].name, "bad.wav");
  assert.deepEqual(result.cleanupFailed, []);
  await assert.rejects(readFile(good), { code: "ENOENT" });
  assert.equal(await readFile(bad, "utf8"), "bad audio");
});

test("cleanup refusal is observable without discarding a successful transcript", async () => {
  const result = await transcribeAudioFiles([{ name: "voice.wav", path: "/tmp/voice.wav" }], {
    transcribe: async () => "spoken text",
    removeProcessed: async () => false,
  });
  assert.deepEqual(result.transcripts, [{ name: "voice.wav", text: "spoken text" }]);
  assert.equal(result.failed.length, 0);
  assert.match(result.cleanupFailed[0].reason, /no longer a managed regular upload/i);
});

test("Slack WebVTT parsing removes cue metadata but keeps complete spoken text", () => {
  assert.equal(
    parseWebVtt("WEBVTT\n\n00:00:00.579 --> 00:00:01.700\n- How are you?\n\n00:00:02.000 --> 00:00:03.000\nSecond line."),
    "How are you? Second line.",
  );
});

test("only Slack HTTPS transcript URLs are accepted", () => {
  assert.equal(isSlackTranscriptUrl("https://files.slack.com/files-tmb/T-F/file.vtt"), true);
  assert.equal(isSlackTranscriptUrl("http://files.slack.com/file.vtt"), false);
  assert.equal(isSlackTranscriptUrl("https://files.slack.com.evil.test/file.vtt"), false);
  assert.equal(isSlackTranscriptUrl("https://example.com/file.vtt"), false);
});

test("completed Slack transcripts use authenticated full VTT instead of a truncated preview", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      headers: new Headers({ "content-type": "text/vtt" }),
      text: async () => "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nComplete long transcript",
    };
  };
  const result = await transcribeSlackAudioFiles([{
    id: "F1",
    name: "voice.m4a",
    transcription: { status: "complete", preview: { content: "Complete…", has_more: true } },
    vtt: "https://files.slack.com/files-tmb/T-F/file.vtt",
  }], { botToken: "xoxb-secret", fetchImpl });

  assert.deepEqual(result, { transcripts: [{ name: "voice.m4a", text: "Complete long transcript" }], failed: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.headers.Authorization, "Bearer xoxb-secret");
});

test("missing metadata refreshes files.info and accepts only a complete preview", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      json: async () => ({
        ok: true,
        file: { transcription: { status: "complete", preview: { content: "How are you?", has_more: false } } },
      }),
    };
  };
  const result = await transcribeSlackAudioFiles([{ id: "F1", name: "voice.m4a" }], { botToken: "xoxb-secret", fetchImpl });
  assert.deepEqual(result, { transcripts: [{ name: "voice.m4a", text: "How are you?" }], failed: [] });
  assert.equal(calls[0].url, "https://slack.com/api/files.info");
  assert.match(String(calls[0].options.body), /file=F1/);
});

test("a truncated Slack preview without VTT is not treated as the full transcript", async () => {
  const result = await transcribeSlackAudioFiles([{
    name: "long.m4a",
    transcription: { status: "complete", preview: { content: "partial", has_more: true } },
  }], { botToken: "xoxb-secret", fetchImpl: async () => { throw new Error("unexpected fetch"); } });
  assert.equal(result.transcripts.length, 0);
  assert.match(result.failed[0].reason, /generate transcript|not ready|incomplete/i);
});

test("disabled local Whisper never downloads audio and uses Slack transcripts in order", async () => {
  let downloads = 0;
  const result = await resolveAudioTranscripts([
    { id: "F1", name: "one.m4a" },
    { id: "F2", name: "two.m4a" },
  ], {
    localEnabled: false,
    downloadLocal: async () => { downloads += 1; },
    slackTranscriber: async (files) => ({ transcripts: [{ name: files[0].name, text: files[0].id }], failed: [] }),
  });
  assert.equal(downloads, 0);
  assert.deepEqual(result.transcripts.map((item) => item.text), ["F1", "F2"]);
});

test("local failures fall back to Slack while local successes stay local", async () => {
  let slackCalls = 0;
  const removed = [];
  const result = await resolveAudioTranscripts([
    { id: "GOOD", name: "good.m4a" },
    { id: "BAD", name: "bad.m4a" },
  ], {
    localEnabled: true,
    downloadLocal: async (file) => ({ ...file, path: `/tmp/${file.id}.m4a` }),
    localTranscriber: async (files) => files[0].id === "GOOD"
      ? { transcripts: [{ name: files[0].name, text: "local text" }], failed: [] }
      : { transcripts: [], failed: [{ name: files[0].name, reason: "Whisper missing" }] },
    slackTranscriber: async (files) => {
      slackCalls += 1;
      return { transcripts: [{ name: files[0].name, text: "Slack text" }], failed: [] };
    },
    removeProcessed: async (file) => { removed.push(file.id); return true; },
  });
  assert.equal(slackCalls, 1);
  assert.deepEqual(result.transcripts.map((item) => item.text), ["local text", "Slack text"]);
  assert.equal(result.localFailed[0].name, "bad.m4a");
  assert.deepEqual(removed, ["GOOD", "BAD"]);
  assert.deepEqual(result.cleanupFailed, []);
});

test("an audio source is retained when neither local nor Slack processing succeeds", async () => {
  let removals = 0;
  const result = await resolveAudioTranscripts([{ id: "BAD", name: "bad.m4a" }], {
    localEnabled: true,
    downloadLocal: async (file) => ({ ...file, path: "/tmp/BAD.m4a" }),
    localTranscriber: async () => ({ transcripts: [], failed: [{ name: "bad.m4a", reason: "Whisper failed" }] }),
    slackTranscriber: async () => ({ transcripts: [], failed: [{ name: "bad.m4a", reason: "Slack failed" }] }),
    removeProcessed: async () => { removals += 1; return true; },
  });
  assert.equal(result.transcripts.length, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(removals, 0);
});

// FFmpeg reports digital silence at its signed-16-bit measurement floor. Whisper must never
// receive it, even if the model would otherwise confidently hallucinate a short word.
test("silent decoded audio produces a named no-speech failure before Whisper", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-silent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "silent.m4a");
  await writeFile(source, "encoded silent audio");
  let modelCalls = 0;
  const runner = async (command, args) => {
    if (command === "ffmpeg") {
      await writeFile(args.at(-1), "decoded silent wav");
      return { stdout: "", stderr: "[Parsed_volumedetect_0 @ 0x123] max_volume: -91.0 dB" };
    }
    modelCalls++;
    return { stdout: "you", stderr: "" };
  };
  const result = await transcribeAudioFiles([{ name: "silent.m4a", path: source }], {
    runner, ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model",
  });
  assert.equal(modelCalls, 0);
  assert.deepEqual(result.transcripts, []);
  assert.equal(result.failed[0].code, "NO_SPEECH");
  assert.match(result.failed[0].reason, /no speech detected/i);
  assert.deepEqual(await readdir(dir), ["silent.m4a"], "scratch is cleaned on silence rejection");
});

test("measured silence is terminal even when Slack supplies a completed transcript", async () => {
  let removals = 0;
  const result = await resolveAudioTranscripts([{
    name: "silent.wav",
    transcription: { status: "complete", preview: { content: "you", has_more: false } },
  }], {
    downloadLocal: async file => ({ ...file, path: "/fixture/silent.wav" }),
    localTranscriber: async () => ({ transcripts: [], failed: [{ reason: "No speech detected in this audio clip.", code: "NO_SPEECH" }] }),
    slackTranscriber: async () => assert.fail("completed VTT cannot override proven silence"),
    removeProcessed: async () => { removals++; return true; },
  });
  assert.deepEqual(result.transcripts, []);
  assert.equal(result.failed[0].code, "NO_SPEECH");
  assert.match(result.failed[0].reason, /no speech detected/i);
  assert.deepEqual(result.localFailed, result.failed);
  assert.equal(removals, 0, "unresolved audio is retained for retry");
});

for (const text of ["you", "Thank you.", "Please summarize the report."]) {
  test(`audible audio keeps the model's text without a phrase blocklist: ${text}`, async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-audible-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const runner = async (command, args) => {
      if (command === "ffmpeg") {
        assert.ok(args.some(arg => arg.endsWith(",volumedetect")));
        await writeFile(args.at(-1), "decoded audible wav");
        return { stdout: "", stderr: "[Parsed_volumedetect_0 @ 0x123] max_volume: -65.0 dB" };
      }
      return { stdout: text, stderr: "" };
    };
    await writeFile(path.join(dir, "word.wav"), "encoded audible audio");
    assert.equal(await transcribeAudioFile(path.join(dir, "word.wav"), {
      runner, ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model",
    }), text);
  });
}

test("missing audio-level analysis fails locally instead of trusting an unchecked model transcript", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-unmeasured-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "word.wav"), "encoded audio");
  await assert.rejects(() => transcribeAudioFile(path.join(dir, "word.wav"), {
    runner: async command => {
      assert.equal(command, "ffmpeg");
      return { stdout: "", stderr: "" };
    }, ffmpegPath: "ffmpeg", cliPath: "whisper", modelPath: "model",
  }), /audio level could not be measured/i);
});

test("real FFmpeg rejects all-zero PCM after AAC encoding and accepts a short signal between silent tails", async (t) => {
  if (spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status !== 0) {
    t.skip("FFmpeg is not installed; deterministic level-analysis and intake regressions still run");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-whisper-codec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const silent = path.join(dir, "silent.m4a");
  await runProcess("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "0.3", "-c:a", "aac", silent]);
  let modelCalls = 0;
  const runner = async (command, args, options) => {
    if (command === "ffmpeg") return runProcess(command, args, options);
    modelCalls++;
    return { stdout: "you", stderr: "" };
  };
  const options = { runner, ffmpegPath: "ffmpeg", cliPath: "whisper-fixture", modelPath: "model" };
  await assert.rejects(() => transcribeAudioFile(silent, options), { code: "NO_SPEECH" });
  assert.equal(modelCalls, 0);
  const cancelled = path.join(dir, "cancelled.wav");
  await runProcess("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
    "aevalsrc=0.1*sin(2*PI*440*t)|-0.1*sin(2*PI*440*t):s=48000:d=0.1", cancelled]);
  await assert.rejects(() => transcribeAudioFile(cancelled, options), { code: "NO_SPEECH" });
  assert.equal(modelCalls, 0, "measure silence after stereo downmix, as heard by the model");

  // A 100 ms signal followed by silence guards against whole-clip mean-energy/duration gates.
  // Recognition is mocked: this verifies signal acceptance and no blacklist of the word "you".
  const audible = path.join(dir, "audible.wav");
  await runProcess("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.1", "-af", "adelay=1000,apad=pad_dur=1", audible]);
  assert.equal(await transcribeAudioFile(audible, options), "you");
  assert.equal(modelCalls, 1);
  assert.deepEqual((await readdir(dir)).sort(), ["audible.wav", "cancelled.wav", "silent.m4a"]);
});
