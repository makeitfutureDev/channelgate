// The gateway-usage skill's built-in video analyzer (src/gateway/gateway-usage/scripts/
// analyze_video.py) against the OpenCV the channel image pins (containers/versions.json). A real
// run on a synthetic 3-second clip: the analyzer must read the clip's metadata, pick timestamped
// frames, write them and a contact sheet, and print its summary. Self-skips unless `python3` can
// `import cv2` — run it with a scratch venv holding the pinned opencv-python-headless first on PATH.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureTestEnv } from "./helpers.js";
ensureTestEnv();

const ANALYZER = fileURLToPath(new URL("../src/gateway/gateway-usage/scripts/analyze_video.py", import.meta.url));

const probe = spawnSync("python3", ["-c", "import cv2, sys; sys.stdout.write(cv2.__version__)"], { encoding: "utf8" });
const CV2_VERSION = probe.status === 0 ? probe.stdout.trim() : "";

// A 3-second, 10 fps clip whose picture changes every second, so the visual-change scan has
// something to find. Written by OpenCV itself, so the test needs no ffmpeg.
const MAKE_CLIP = `
import sys, cv2, numpy as np
out = cv2.VideoWriter(sys.argv[1], cv2.VideoWriter_fourcc(*"mp4v"), 10.0, (320, 240))
assert out.isOpened(), "VideoWriter could not open"
for i in range(30):
    frame = np.zeros((240, 320, 3), dtype=np.uint8)
    frame[:, :] = [(i // 10) * 100, 40, 255 - (i // 10) * 100]
    cv2.putText(frame, str(i), (20, 200), cv2.FONT_HERSHEY_SIMPLEX, 4, (255, 255, 255), 6)
    out.write(frame)
out.release()
`;

test(`analyze_video.py turns a 3-second clip into timestamped frames, a contact sheet and a manifest (cv2 ${CV2_VERSION || "missing"})`, { skip: CV2_VERSION ? false : "python3 cannot import cv2", timeout: 120_000 }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-video-smoke-"));
  try {
    const clip = path.join(dir, "clip.mp4");
    const made = spawnSync("python3", ["-c", MAKE_CLIP, clip], { encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);

    const outDir = path.join(dir, "out");
    const run = spawnSync("python3", [ANALYZER, clip, "--output-dir", outDir, "--max-frames", "6", "--skip-transcription"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);

    const summary = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "");
    assert.equal(summary.output_dir, outDir);
    assert.ok(Math.abs(summary.duration_seconds - 3) < 0.2, `duration ${summary.duration_seconds}`);
    assert.ok(summary.selected_frames >= 3 && summary.selected_frames <= 6, `selected ${summary.selected_frames}`);
    assert.equal(summary.transcription_status, "skipped");
    assert.equal(summary.transcript_segments, 0);

    const manifest = JSON.parse(readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    assert.equal(manifest.width, 320);
    assert.equal(manifest.height, 240);
    assert.equal(manifest.frame_count, 30);
    assert.equal(manifest.fps, 10);
    assert.equal(manifest.selected_frame_count, summary.selected_frames);
    assert.equal(manifest.transcription.status, "skipped");
    assert.equal(manifest.frames[0].timestamp, "00:00:00.000");
    assert.equal(manifest.frames[0].reason, "start");
    for (const frame of manifest.frames) {
      assert.match(frame.file, /^frames\/frame-\d{3}-\d{6}\.\d{3}s\.jpg$/);
      assert.ok(frame.timestamp_seconds >= 0 && frame.timestamp_seconds <= 3);
      const bytes = readFileSync(path.join(outDir, frame.file));
      assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff], `${frame.file} is a JPEG`);
    }
    const times = manifest.frames.map((frame: { timestamp_seconds: number }) => frame.timestamp_seconds);
    assert.deepEqual(times, [...times].sort((a, b) => a - b), "frames are in time order");

    const sheet = readFileSync(path.join(outDir, "contact-sheet.jpg"));
    assert.deepEqual([...sheet.subarray(0, 3)], [0xff, 0xd8, 0xff], "contact sheet is a JPEG");
    assert.ok(existsSync(path.join(outDir, "transcript.json")));
    assert.equal(readFileSync(path.join(outDir, "transcript.txt"), "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
