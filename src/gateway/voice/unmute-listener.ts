// The gateway's own listener for "unmute" on a call muted by voice (mute-words.ts).
//
// While the caller is muted the voice provider receives nothing. The browser keeps sending its
// 16 kHz PCM to the gateway instead, and this listener — never the provider — decides whether the
// caller said an unmute phrase: an energy gate cuts the audio into short utterances, each one is
// transcribed by the small local whisper.cpp model (behind its Silero voice-activity check) and compared with the phrases, and the audio is
// thrown away. Nothing is stored, logged or forwarded; a long utterance is not a command and is
// not even transcribed.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildChildEnv } from "../../engines/child-env.js";
import { whisperCliPath, whisperListenerModelPath, whisperVadModelPath } from "../../config/paths.js";
import { createSemaphore } from "../../util/semaphore.js";
import { dropWhisperPhantoms } from "../whisper-phantoms.ts";
import { listenerPrompt, matchesPhrase, unmuteCandidates, type VoicePhrases } from "./mute-words.ts";

export const LISTENER_SAMPLE_RATE = 16_000;
const FRAME = 320; // 20 ms
const START_FRAMES = 3; // 60 ms of voice opens an utterance
const PREROLL_FRAMES = 15; // 300 ms kept from before it
const END_FRAMES = 35; // 700 ms of quiet closes it
const MIN_VOICED_FRAMES = 10; // 200 ms
const MAX_FRAMES = 250; // 5 s: longer is talk, not a command
const MIN_LEVEL = 0.012; // ≈ -38 dBFS after the browser's gain control
const TRANSCRIBE_TIMEOUT_MS = 15_000;

// Calls share the host: at most two utterances are transcribed at the same time gateway-wide.
const slots = createSemaphore(2);

export function unmuteListenerAvailable(): boolean {
  return existsSync(whisperCliPath()) && existsSync(whisperListenerModelPath()) && existsSync(whisperVadModelPath());
}

// A 16-bit mono WAV around raw PCM.
export function wavFile(pcm: Buffer, sampleRate = LISTENER_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
  header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24); header.writeUInt32LE(sampleRate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function runWhisper(args: string[], cliPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const bin = path.dirname(cliPath), lib = path.join(path.dirname(bin), "lib");
    const child = spawn(cliPath, args, {
      env: buildChildEnv({ LD_LIBRARY_PATH: [bin, lib, process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) }) as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "ignore"], shell: false,
    });
    let out = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, TRANSCRIBE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { if (out.length < 8192) out += chunk; });
    child.on("error", (error: Error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code: number | null) => { clearTimeout(timer); if (code === 0) resolve(out); else reject(new Error(`whisper-cli exited with ${code}`)); });
  });
}

// One utterance → text, with the small local model primed with the unmute phrases.
// Silero VAD runs first: a primed model "hears" its prompt in a hum or a cough, and VAD drops those.
export async function transcribeUtterance(pcm: Buffer, { prompt = "", cliPath = whisperCliPath(), modelPath = whisperListenerModelPath(), vadModelPath = whisperVadModelPath() } = {}): Promise<string> {
  const release = await slots.acquire();
  const dir = await mkdtemp(path.join(os.tmpdir(), "cg-unmute-"));
  try {
    const file = path.join(dir, "utterance.wav");
    await writeFile(file, wavFile(pcm), { mode: 0o600 });
    const args = ["-m", modelPath, "-f", file, "-nt", "-np", "-l", "auto", "-t", "4", "--vad", "-vm", vadModelPath];
    if (prompt) args.push("--prompt", prompt);
    return dropWhisperPhantoms(await runWhisper(args, cliPath)).replace(/\s+/g, " ").trim();
  } finally {
    release();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface UnmuteListener { push(chunk: Buffer): void; close(): void; readonly closed: boolean }

export function createUnmuteListener({
  phrases, onUnmute, transcribe = transcribeUtterance, onError = () => {},
}: {
  phrases: VoicePhrases;
  onUnmute: (text: string) => void;
  transcribe?: (pcm: Buffer, options: { prompt: string }) => Promise<string>;
  onError?: (error: unknown) => void;
}): UnmuteListener {
  const accepted = unmuteCandidates(phrases);
  const prompt = listenerPrompt(phrases);
  let closed = false, carry = Buffer.alloc(0);
  let floor = 0.003, run = 0, quiet = 0, voiced = 0, tooLong = false;
  let speaking = false;
  const preroll: Buffer[] = [];
  let frames: Buffer[] = [];
  let busy = false, pending: Buffer | null = null;

  async function check(pcm: Buffer) {
    if (busy) { pending = pcm; return; }
    busy = true;
    try {
      let next: Buffer | null = pcm;
      while (next && !closed) {
        const text = await transcribe(next, { prompt });
        if (!closed && matchesPhrase(text, accepted)) { closed = true; onUnmute(text); break; }
        next = pending; pending = null;
      }
    } catch (error) { onError(error); } finally { busy = false; pending = null; }
  }

  function finish() {
    const utterance = frames; frames = []; speaking = false;
    if (!tooLong && voiced >= MIN_VOICED_FRAMES) void check(Buffer.concat(utterance));
    voiced = 0; quiet = 0; tooLong = false;
  }

  function frame(samples: Buffer) {
    let sum = 0;
    for (let i = 0; i < samples.length; i += 2) { const v = samples.readInt16LE(i) / 32768; sum += v * v; }
    const level = Math.sqrt(sum / (samples.length / 2));
    const loud = level > Math.max(MIN_LEVEL, floor * 3);
    if (!speaking) {
      if (!loud) floor = Math.max(0.0005, floor * 0.95 + level * 0.05);
      preroll.push(samples); if (preroll.length > PREROLL_FRAMES) preroll.shift();
      run = loud ? run + 1 : 0;
      if (run >= START_FRAMES) { speaking = true; frames = preroll.splice(0); voiced = run; quiet = 0; run = 0; }
      return;
    }
    if (tooLong) { if (loud) quiet = 0; else if (++quiet >= END_FRAMES) finish(); return; }
    frames.push(samples);
    if (loud) { voiced++; quiet = 0; } else quiet++;
    if (frames.length > MAX_FRAMES) { tooLong = true; frames = []; quiet = loud ? 0 : quiet; return; }
    if (quiet >= END_FRAMES) finish();
  }

  return {
    push(chunk: Buffer) {
      if (closed || !Buffer.isBuffer(chunk) || !chunk.length) return;
      let data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const whole = data.length - (data.length % (FRAME * 2));
      for (let offset = 0; offset < whole; offset += FRAME * 2) frame(data.subarray(offset, offset + FRAME * 2));
      carry = Buffer.from(data.subarray(whole));
      data = Buffer.alloc(0);
    },
    close() { closed = true; frames = []; preroll.length = 0; pending = null; carry = Buffer.alloc(0); },
    get closed() { return closed; },
  };
}
