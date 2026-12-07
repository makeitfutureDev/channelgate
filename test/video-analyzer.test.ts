import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const analyzer = fileURLToPath(new URL("../src/gateway/gateway-usage/scripts/analyze_video.py", import.meta.url));

// Import only the script's standard-library code. The stub below replaces faster-whisper,
// so these regressions need Python but no model, audio decoder, OpenCV or network access.
function runPython(body: string): unknown {
  const result = spawnSync("python3", ["-B", "-c", `
import importlib.util
import json
import sys
from pathlib import Path
from types import SimpleNamespace as Record

spec = importlib.util.spec_from_file_location("analyze_video", sys.argv[1])
analyzer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(analyzer)
${body}
`, analyzer], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("video speech bounds follow words rather than segments stretched across silence", () => {
  assert.deepEqual(runPython(`
segments = [
    Record(start=4.85, end=35.03, text=" Hello! ", words=[Record(start=4.85, end=9.07)]),
    Record(start=35.03, end=38.03, text=" Second. ", words=[Record(start=35.19, end=38.03)]),
    Record(start=38.03, end=67.34, text=" Third. ", words=[Record(start=65.22, end=66.22), Record(start=66.44, end=67.16)]),
    Record(start=67.34, end=97.31, text=" Fourth. ", words=[Record(start=95.15, end=96.97)]),
]
print(json.dumps([analyzer.segment_record(segment) for segment in segments]))
`), [
    { start: 4.85, end: 9.07, text: "Hello!" },
    { start: 35.19, end: 38.03, text: "Second." },
    { start: 65.22, end: 67.16, text: "Third." },
    { start: 95.15, end: 96.97, text: "Fourth." },
  ]);
});

test("video speech bounds retain segment times when word alignment is unavailable", () => {
  assert.deepEqual(runPython(`
segments = [Record(start=1.23456, end=2.34567, text=" No words. ", words=words) for words in [None, []]]
print(json.dumps([analyzer.segment_record(segment) for segment in segments]))
`), [
    { start: 1.235, end: 2.346, text: "No words." },
    { start: 1.235, end: 2.346, text: "No words." },
  ]);
});

test("transcribe requests word alignment and maps the lazy segments into the existing schema", () => {
  assert.deepEqual(runPython(`
calls = []
class WhisperModel:
    def __init__(self, model, **options):
        calls.append({"model": model, **options})
    def transcribe(self, video, **options):
        calls.append({"video": video, **options})
        return iter([Record(start=38.03, end=67.34, text=" Speech. ", words=[Record(start=65.22, end=67.16)])]), Record(language="en", language_probability=0.987654)
sys.modules["faster_whisper"] = Record(WhisperModel=WhisperModel)
result = analyzer.transcribe(Path("sparse.mp4"), "small", "en")
print(json.dumps({"calls": calls, "result": result}))
`), {
    calls: [
      { model: "small", device: "cpu", compute_type: "int8" },
      { video: "sparse.mp4", language: "en", beam_size: 5, vad_filter: true, word_timestamps: true },
    ],
    result: {
      status: "ok", language: "en", language_probability: 0.9877,
      segments: [{ start: 65.22, end: 67.16, text: "Speech." }],
    },
  });
});

test("a silent video retains an empty successful transcript", () => {
  assert.deepEqual(runPython(`
class WhisperModel:
    def __init__(self, *args, **options):
        pass
    def transcribe(self, *args, **options):
        return iter([]), Record(language="en", language_probability=0)
sys.modules["faster_whisper"] = Record(WhisperModel=WhisperModel)
print(json.dumps(analyzer.transcribe(Path("silent.mp4"), "small", None)))
`), { status: "ok", language: "en", language_probability: 0, segments: [] });
});
