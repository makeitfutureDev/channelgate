import { getMediaTranscriptionConfig } from "../config/settings.js";
import { isVideoAttachment } from "./attachment-note.ts";
import { transcribeGeminiFile, type TranscriptionFile } from "./gemini-transcription.ts";
import { isAudioFile, transcribeAudioFiles, transcribeMediaFiles } from "./transcribe.js";
import { WHISPER_REPAIR_HINT, whisperStatus, whisperUnavailableReason, type WhisperStatus } from "./whisper-status.ts";

type MediaMetadata = { mimetype?: unknown; name?: string; path?: string };

export function mediaKind(file?: MediaMetadata | null) {
  if (!file) return "";
  const type = String(file.mimetype || "").trim().toLowerCase();
  if (type.startsWith("audio/")) return "audio";
  const media = { ...file, mimetype: type };
  if (isVideoAttachment(media)) return "video";
  return isAudioFile(media) ? "audio" : "";
}

type MediaFile = TranscriptionFile & { root?: string };
type MediaOptions = { signal?: AbortSignal; root?: string; removeProcessed?: ((file: MediaFile) => Promise<boolean>) | null };
interface TranscriptionSelection {
  override?: string;
  allowNetwork?: boolean;
  localStatus?: WhisperStatus;
  config?: { provider: string; model: string; apiKey: string };
  transcribe?: typeof transcribeAudioFiles;
}

export function selectTranscription({ override = "", allowNetwork = false, localStatus, config = getMediaTranscriptionConfig(), transcribe = transcribeAudioFiles }: TranscriptionSelection = {}) {
  const provider = override || config.provider;
  if (provider === "cloud") {
    const unavailable = !allowNetwork ? "Cloud transcription needs Allow network in this conversation."
      : !config.apiKey ? "Cloud transcription needs a Gemini API key in Admin → Settings → Messages." : "";
    return {
      provider: "cloud" as const, unavailable, slackFallback: false, label: `Transcribing with Gemini (${config.model})`,
      transcribe: (files: MediaFile[], options: MediaOptions) => transcribeMediaFiles(files, options, (file: MediaFile) =>
        transcribeGeminiFile(file, { ...config, signal: options.signal, root: file.root || options.root || "" })),
    };
  }
  const status = localStatus || whisperStatus();
  const unavailable = status.ready ? "" : status.enabled ? `${whisperUnavailableReason(status)} ${WHISPER_REPAIR_HINT}`
    : "Local transcription is disabled. Ask an administrator to enable local Whisper in Settings.";
  return { provider: "local" as const, unavailable, slackFallback: !override, label: "Transcribing locally with Whisper", transcribe, localStatus: status };
}
