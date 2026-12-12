// The portable audio path is local-only. Never call Slack transcript discovery for another surface.
import path from 'node:path';
import { whisperStatus, whisperUnavailableReason, WHISPER_REPAIR_HINT } from '../gateway/whisper-status.ts';
import { isAudioFile, transcribeAudioFiles, composeVoicePrompt } from '../gateway/transcribe.js';
import { safeFileName } from './attachments.js';

export function hasVoiceAttachments(message) {
  return (message.attachments || []).some((file) => isAudioFile({ name: file.name, mimetype: file.contentType }));
}

/** @param {ReturnType<typeof import("./inbound.js").makeInbound>} message
 * @param {string[]} paths
 * @param {{signal?: AbortSignal, enabled?: boolean, status?: import("../gateway/whisper-status.ts").WhisperStatus, transcribe?: typeof transcribeAudioFiles, removeProcessed?: ((file: {path: string}) => Promise<boolean>) | null, root?: string}} options
 * `root` is the folder the attachments were saved under (the conversation's work folder): the
 * transcriber opens each clip contained to it (transcribe.js). */
export async function prepareVoiceAttachments(message, paths, {
  signal, enabled = undefined, status = undefined, transcribe = transcribeAudioFiles, removeProcessed = null, root = '',
} = {}) {
  signal?.throwIfAborted();
  // Only an INSTALLED local Whisper can transcribe; "on" with a missing piece names what is missing.
  // `enabled` is the injected-transcriber seam: it states the availability outright.
  const whisper = status
    || (typeof enabled === 'boolean' ? { enabled, ready: enabled, missing: [] } : null)
    || (hasVoiceAttachments(message) ? whisperStatus() : { enabled: true, ready: true, missing: [] });
  const unavailable = whisper.ready ? ''
    : whisper.enabled ? `${whisperUnavailableReason(whisper)} ${WHISPER_REPAIR_HINT} Until then, send the request as text.`
      : 'Local voice transcription is disabled. Ask an administrator to enable Whisper or send the message as text.';
  const pending = new Map(paths.map((file) => [path.basename(file), file]));
  const audioPaths = new Set();
  const audio = [];
  const failed = [];
  let hasVoice = false;
  // The attachment sink prefixes the ORIGINAL index, including failed downloads. Match that
  // stable index/name pair; zipping successful paths to all source metadata misclassifies files.
  for (const [index, file] of (message.attachments || []).entries()) {
    if (!isAudioFile({ name: file.name, mimetype: file.contentType })) continue;
    hasVoice = true;
    const name = safeFileName(file.name, index);
    const saved = pending.get(`${index + 1}-${name}`);
    if (saved) audioPaths.add(saved);
    if (!saved) failed.push({ name, reason: 'Audio could not be downloaded on this surface.' });
    else if (unavailable) failed.push({ name, reason: unavailable });
    else audio.push({ name, path: saved });
  }
  let transcripts = [];
  let cleanupFailed = [];
  if (audio.length) {
    try {
      const result = await transcribe(audio, { signal, removeProcessed, root });
      transcripts = (result.transcripts || []).filter((item) => String(item.text || '').trim());
      failed.push(...(result.failed || []));
      cleanupFailed = result.cleanupFailed || [];
      for (const file of audio) if (!transcripts.some((item) => item.name === file.name) && !failed.some((item) => item.name === file.name)) failed.push({ name: file.name, reason: 'Local Whisper detected no speech.' });
    } catch (error) {
      signal?.throwIfAborted();
      failed.push(...audio.map((file) => ({ name: file.name, reason: 'Local transcription failed. Ask an administrator to check the Whisper installation, or send text.' })));
    }
  }
  signal?.throwIfAborted();
  return {
    paths: paths.filter((file) => !audioPaths.has(file)),
    text: composeVoicePrompt({ text: message.text, transcripts, failed }),
    hasVoice,
    transcripts,
    hasPrompt: Boolean(String(message.text || '').trim() || transcripts.length),
    failed,
    failureNotice: failed.length ? composeVoicePrompt({ failed }) : '',
    cleanupFailed,
  };
}
