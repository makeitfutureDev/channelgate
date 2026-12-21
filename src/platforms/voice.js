// Shared chat surfaces transcribe audio and video before handing the request to the engine.
import path from 'node:path';
import { transcriptionDirective } from "../config/transcription.ts";
import { mediaKind, selectTranscription } from '../gateway/media-transcription.ts';
import { transcribeAudioFiles, composeVoicePrompt } from '../gateway/transcribe.js';
import { safeFileName } from './attachments.js';

export function hasVoiceAttachments(message) {
  return (message.attachments || []).some((file) => mediaKind({ name: file.name, mimetype: file.contentType }));
}

/** @param {ReturnType<typeof import("./inbound.js").makeInbound>} message
 * @param {string[]} paths
 * @param {{signal?: AbortSignal, enabled?: boolean, status?: import("../gateway/whisper-status.ts").WhisperStatus, transcribe?: typeof transcribeAudioFiles, removeProcessed?: ((file: {path: string}) => Promise<boolean>) | null, root?: string, allowNetwork?: boolean, onTranscribing?: (label: string) => void}} options
 * `root` is the folder the attachments were saved under (the conversation's work folder): the
 * transcriber opens each clip contained to it (transcribe.js). */
export async function prepareVoiceAttachments(message, paths, {
  signal, enabled = undefined, status = undefined, transcribe = transcribeAudioFiles, removeProcessed = null, root = '', allowNetwork = false, onTranscribing,
} = {}) {
  signal?.throwIfAborted();
  const hasVoice = hasVoiceAttachments(message);
  const { text, override } = hasVoice ? transcriptionDirective(message.text) : { text: message.text, override: "" };
  const selection = hasVoice ? selectTranscription({ override, allowNetwork, transcribe,
    localStatus: status || (typeof enabled === 'boolean' ? { enabled, ready: enabled, missing: [] } : undefined),
  }) : null;
  const unavailable = selection?.unavailable || "";
  const pending = new Map(paths.map((file) => [path.basename(file), file]));
  const audioPaths = new Set();
  const media = [];
  const videoPaths = new Set();
  const failed = [];
  // The attachment sink prefixes the ORIGINAL index, including failed downloads. Match that
  // stable index/name pair; zipping successful paths to all source metadata misclassifies files.
  for (const [index, file] of (message.attachments || []).entries()) {
    const kind = mediaKind({ name: file.name, mimetype: file.contentType });
    if (!kind) continue;
    const name = safeFileName(file.name, index);
    const saved = pending.get(`${index + 1}-${name}`);
    const video = kind === 'video';
    if (saved) (video ? videoPaths : audioPaths).add(saved);
    if (!saved) failed.push({ name, reason: 'The recording could not be downloaded on this surface.' });
    else if (unavailable) failed.push({ name, reason: unavailable });
    else media.push({ name, path: saved, mimetype: file.contentType, video });
  }
  let transcripts = [];
  let cleanupFailed = [];
  if (media.length && selection) {
    onTranscribing?.(selection.label);
    try {
      const result = await selection.transcribe(media, {
        signal, root,
        removeProcessed: removeProcessed ? (file) => file.video ? Promise.resolve(true) : removeProcessed(file) : null,
      });
      transcripts = (result.transcripts || []).filter((item) => String(item.text || '').trim() || String(item.visualContext || '').trim());
      failed.push(...(result.failed || []));
      cleanupFailed = result.cleanupFailed || [];
      for (const file of media) if (!transcripts.some((item) => item.name === file.name) && !failed.some((item) => item.name === file.name)) failed.push({ name: file.name, reason: 'No speech detected in this recording.' });
    } catch {
      signal?.throwIfAborted();
      const backend = selection.provider === 'cloud' ? 'Cloud' : 'Local';
      failed.push(...media.map((file) => ({ name: file.name, reason: `${backend} transcription failed. Please send your request as text or ask an administrator to check transcription settings.` })));
    }
  }
  signal?.throwIfAborted();
  return {
    paths: paths.filter((file) => !audioPaths.has(file)),
    videoPaths,
    provider: selection?.provider,
    text: composeVoicePrompt({ text, transcripts, failed }),
    hasVoice,
    transcripts,
    hasPrompt: Boolean(String(text || '').trim() || transcripts.length),
    failed,
    failureNotice: failed.length ? composeVoicePrompt({ failed }) : '',
    cleanupFailed,
  };
}
