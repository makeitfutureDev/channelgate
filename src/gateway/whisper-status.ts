// Is local voice transcription actually usable on this host — not merely turned on?
//
// The "Voice notes" setting only says local Whisper is allowed. A gateway can have it on with
// nothing installed: a system-service install whose setup ran under another account, or an update
// that could not install ffmpeg. This check is what the admin UI, the chat surfaces and the boot
// log read, so "on" is never shown as working while every voice note silently falls through.
// Cheap filesystem checks only: it runs for every voice note and every settings read.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";
import { getWhisperEnabled } from "../config/settings.js";
import { whisperCliPath, whisperModelPath } from "../config/paths.js";

export type WhisperComponent = "ffmpeg" | "whisper.cpp" | "speech model";

export interface WhisperStatus {
  enabled: boolean;
  ready: boolean;
  missing: WhisperComponent[];
}

function executable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// The transcriber spawns `WHISPER_FFMPEG_PATH || "ffmpeg"`, resolved through the daemon's PATH.
export function findFfmpeg(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.WHISPER_FFMPEG_PATH;
  if (configured) {
    if (configured.includes("/")) return executable(path.resolve(configured)) ? path.resolve(configured) : null;
  }
  const name = configured || "ffmpeg";
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return null;
}

export function whisperStatus({
  enabled = getWhisperEnabled(),
  ffmpeg = () => findFfmpeg(),
  cliPath = whisperCliPath(),
  modelPath = whisperModelPath(),
  exists = existsSync,
}: {
  enabled?: boolean;
  ffmpeg?: () => string | null;
  cliPath?: string;
  modelPath?: string;
  exists?: (file: string) => boolean;
} = {}): WhisperStatus {
  if (!enabled) return { enabled: false, ready: false, missing: [] };
  const missing: WhisperComponent[] = [];
  if (!ffmpeg()) missing.push("ffmpeg");
  if (!exists(cliPath)) missing.push("whisper.cpp");
  if (!exists(modelPath)) missing.push("speech model");
  return { enabled: true, ready: missing.length === 0, missing };
}

export const WHISPER_REPAIR_HINT = "An administrator installs it with `npm run whisper:install` as the account the gateway runs as (ffmpeg needs root: `apt-get install -y ffmpeg`), or re-runs `sudo bash scripts/install-systemd.sh --with-whisper` on a system-service install.";

// One sentence for chat surfaces and logs: why a voice note could not be transcribed locally.
export function whisperUnavailableReason(status: WhisperStatus): string {
  if (!status.enabled) return "Local voice transcription is turned off on this gateway.";
  if (!status.ready) return `Local voice transcription is turned on but not installed on this server (missing: ${status.missing.join(", ")}).`;
  return "Local voice transcription failed for this clip.";
}
