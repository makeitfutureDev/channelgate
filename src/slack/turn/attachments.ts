// The Slack turn's attachment stage: download the message's files into the gated folder, resolve
// voice clips to transcripts, and build the request the engine receives with its attachment notes
// and the provenance line. Moved out of src/slack/message-pipeline.js, whose slackMessages object
// still exposes it as its prepareAttachments stage of the shared lifecycle
// (src/gateway/message-flow.ts).
//
// What it must keep: the download cap and no-follow writes (src/slack/download.js), the shared
// saved-file note (src/gateway/attachment-note.ts), a failed download named to the engine with its
// reason and never pretended, and raw audio never handed to an engine as an attachment.
import path from "node:path";
import { renderInboundMentions } from "../../platforms/inbound-mentions.ts";
import { handledMessage } from "../../gateway/message-flow.ts";
import { effectiveWorkDir } from "../../gateway/folders.js";
import { getUser } from "../../config/store.js";
import { logEvent } from "../../util/logger.js";
import { removeRegularFileWithin } from "../../gateway/safe-fs.js";
import { composeVoicePrompt as composeVoicePromptJs, resolveAudioTranscripts as resolveAudioTranscriptsJs } from "../../gateway/transcribe.js";
import { attachmentNote } from "../../gateway/attachment-note.ts";
import type { AttachmentNoteFile, AttachmentSharer } from "../../gateway/attachment-note.ts";
import { resolveSlackAuthorLabel } from "./thread-context.ts";
import type { SlackHistoryClient } from "./thread-context.ts";
import { transcriptionDirective } from "../../config/transcription.ts";
import { mediaKind, selectTranscription } from "../../gateway/media-transcription.ts";
import { resolveSlackConfig } from "../../config/settings.js";
import { ATTACHMENT_MAX_BYTES } from "../../util/bounded-bytes.js";
import { attachmentPath, downloadSlackFiles, formatBytes, isAttachmentOnDisk, shouldAnnounceDownload, uploadsSubFor, wasAttachmentDelivered } from "../download.js";
import { postVoiceTranscripts } from "../voice-transcripts.js";
import { formatSlackTables } from "../block-content.js";
import { neutralizeSentinels } from "../util.js";
import { getDirectory } from "../directory.js";
import { formatAppContextProvenance } from "../app-context.js";
import { setAssistantStatus } from "../progress.js";
import { SLACK_MENTION_RE } from "../message-normalize.js";

// `sharedIn`: set by the canonical-message recovery (src/slack/attachments.js) on a file taken from
// an EARLIER thread message: which message, and who posted it.
type SharedIn = { from?: string; ts?: string; user?: string; bot_id?: string; username?: string };
type SlackFile = { id?: string; name?: string; size?: number; carriedFrom?: string; sharedIn?: SharedIn; [key: string]: unknown };
type SavedFile = { path?: string; name?: string; skipped?: string; mimetype?: string; [key: string]: unknown };
type VoiceItem = { name?: string; reason?: string; code?: string; sharedBy?: string };
type VoiceResult = {
  transcripts: unknown[];
  failed: VoiceItem[];
  localFailed: VoiceItem[];
  cleanupFailed: VoiceItem[];
};
type AttachmentDest = { root: string; sub: string; maxBytes?: number };
// The parts of src/gateway/transcribe.js this stage uses. The module is JavaScript, and the types
// TypeScript infers from its destructuring defaults are narrower than what it accepts.
type AudioTranscriptResolver = (files: SlackFile[], options: {
  localEnabled: boolean;
  downloadLocal: (file: SlackFile) => Promise<SavedFile>;
  removeProcessed: (file: SavedFile) => Promise<unknown>;
  slackOptions: { botToken: string };
  localTranscriber: ReturnType<typeof selectTranscription>["transcribe"];
  localOptions: { root: string };
  useSlackFallback: (file: SlackFile) => boolean;
  unavailable: string;
}) => Promise<VoiceResult>;
type VoicePromptComposer = (input: { text: string } & VoiceResult) => string;
const resolveAudioTranscripts = resolveAudioTranscriptsJs as unknown as AudioTranscriptResolver;
const composeVoicePrompt = composeVoicePromptJs as unknown as VoicePromptComposer;

/** The fields of a Slack turn (slackMessages.admitted in src/slack/message-pipeline.js) this stage reads. */
export type SlackAttachmentTurn = {
  client: { chat: { postMessage: (message: Record<string, unknown>) => Promise<unknown> }; users?: SlackHistoryClient["users"] };
  event: { channel: string; user: string; ts: string; thread_ts?: string };
  entry: { slug: string; name?: string };
  meta: { isDM?: boolean; [key: string]: unknown };
  threadKey: string;
  threadOpts: Record<string, unknown>;
  isDM: boolean;
  prompt: string;
  files: SlackFile[];
  slackTables: unknown[];
  compactPassthrough: boolean;
  threadClean: boolean;
  options: { activeViewContext?: unknown; botUserId?: string };
};

/**
 * Who shared each file the requester did not attach: a file the recovery took from an earlier
 * thread message posted by someone else, named the way the thread context names that author
 * (turn/thread-context.ts). A file of the requester's own, earlier message or this one, has none.
 */
export async function fileSharers(
  files: SlackFile[],
  { client, requester, botUserId = "" }: { client: SlackAttachmentTurn["client"]; requester: string; botUserId?: string },
): Promise<Map<SlackFile, AttachmentSharer>> {
  const sharers = new Map<SlackFile, AttachmentSharer>();
  const labels = new Map<string, Promise<string>>();
  const directory = { users: client.users || { info: async () => ({}) } };
  for (const file of files) {
    const source = file?.sharedIn;
    if (!source || typeof source !== "object") continue;
    if (source.user && source.user === requester) continue;
    const key = `${source.user || ""}\u0000${source.bot_id || ""}\u0000${source.username || ""}`;
    if (!labels.has(key)) labels.set(key, resolveSlackAuthorLabel(directory, source, botUserId));
    const label = neutralizeSentinels(await labels.get(key));
    sharers.set(file, { label, from: source.from === "root" ? "root" : "previous" });
  }
  return sharers;
}

export type PreparedSlackAttachments = {
  promptForClaude: string;
  attachmentPaths: string[];
  /**
   * Thread-root files this turn carried whose bytes an earlier turn already saved: not downloaded
   * again, and named to the engine only when its session starts fresh (gateway/run-attempts/attempt.ts).
   */
  earlierAttachments: AttachmentNoteFile[];
  provenance: string;
  started: { files: number; carried: number };
};

// A file carried into a reply from the thread ROOT (attachments.js marks it `carriedFrom:"root"`)
// is a RETRY of a delivery that never happened — the root turn refused it (an old cap, a Slack
// hiccup) and the person is asking again in the thread. It is downloaded only when its bytes are
// not already in the thread folder and no successful-delivery receipt survives media cleanup.
// Receipt-suppressed files whose local bytes are missing are returned separately for recovery guidance.
// It is never re-attempted when Slack's declared size is still
// over the cap: that refusal was already reported at the root, and repeating it on every reply
// would turn one oversize file into a nag. Files attached to the reply itself always go through.
// A carried file whose bytes ARE on disk is returned in `onDisk`: no second download, but a
// session new to this harness (a switched thread) has never been told its path, so the run core
// names it to a fresh session (`earlierAttachments`), never to one that resumes.
export async function classifyCarriedRootFiles<T extends SlackFile>(
  files: T[],
  { root, sub, maxBytes = ATTACHMENT_MAX_BYTES }: AttachmentDest = {} as AttachmentDest,
): Promise<{ wantedFiles: T[]; previouslyDeliveredMissing: T[]; onDisk: T[] }> {
  const wantedFiles: T[] = [];
  const previouslyDeliveredMissing: T[] = [];
  const onDisk: T[] = [];
  for (const f of files) {
    if (f?.carriedFrom !== "root") { wantedFiles.push(f); continue; }
    if (f.size && f.size > maxBytes) continue;
    if (await isAttachmentOnDisk(root, sub, f)) { onDisk.push(f); continue; }
    if (await wasAttachmentDelivered(root, sub, f)) { previouslyDeliveredMissing.push(f); continue; }
    wantedFiles.push(f);
  }
  return { wantedFiles, previouslyDeliveredMissing, onDisk };
}

/**
 * The files of earlier thread messages whose bytes are in this thread's uploads folder, as the
 * note lists them: their EXISTING paths, nothing downloaded. Audio is left out (an engine gets a
 * transcript, never raw audio), and so is anything not a regular, non-empty file at its own path.
 */
export async function savedThreadFiles(files: unknown[], { root, sub }: AttachmentDest): Promise<AttachmentNoteFile[]> {
  const saved: AttachmentNoteFile[] = [];
  for (const file of files as SlackFile[]) {
    if (!file || typeof file !== "object" || !file.id || mediaKind(file) === "audio") continue;
    if (!(await isAttachmentOnDisk(root, sub, file))) continue;
    const mimetype = typeof file.mimetype === "string" ? file.mimetype : null;
    saved.push({ path: attachmentPath(root, sub, file), mimetype, name: typeof file.name === "string" ? file.name : null });
  }
  return saved;
}

export async function filterCarriedRootFiles<T extends SlackFile>(files: T[], dest: AttachmentDest): Promise<T[]> {
  return (await classifyCarriedRootFiles(files, dest)).wantedFiles;
}

function missingDeliveredAttachmentNote(files: SlackFile[]): string {
  const lines = files.flatMap((file) => {
    // Only bounded id/name metadata enters the prompt, never the descriptor's private URLs.
    const id = String(file.id || "");
    if (!/^F[A-Z0-9]{1,79}$/i.test(id)) return [];
    const name = path.basename(neutralizeSentinels(String(file.name || "file")))
      .replace(/[^a-zA-Z0-9._\- ]/g, "_").slice(0, 160) || "file";
    return [`- file_id: ${id}; name: ${name}`];
  });
  return lines.length
    ? `\n\n[Earlier thread attachment(s): previously delivered; its local copy is now absent.\n${lines.join("\n")}\nIt was not downloaded again automatically. If needed for this request, call conversation_download_file with this file_id as its file argument and read the returned local path. Do not ask the user to re-upload it.\n]`
    : "";
}

export async function prepareSlackAttachments({
  client, event, entry, meta, threadKey, threadOpts, isDM, prompt, files, slackTables,
  compactPassthrough, threadClean, options: { activeViewContext, botUserId = "" },
}: SlackAttachmentTurn) {
  // Download accepted ordinary attachments into the gated folder. Media is transcribed there
  // before the engine runs. Raw voice clips stay out of the engine's attachment list.
  // uploads/<thread ts>/<slack file id>-<name>: the thread ts groups a conversation's files,
  // the file id keeps same-named attachments from different messages apart. A file carried in
  // from the thread root is wanted only while its bytes are missing and it was never delivered.
  const dest = { root: effectiveWorkDir(entry.slug, meta), sub: uploadsSubFor(threadKey) };
  if (compactPassthrough && files.length) {
    await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "Attachments are ignored for `/compact`." });
  }
  const { wantedFiles, previouslyDeliveredMissing, onDisk } = !compactPassthrough && files.length
    ? await classifyCarriedRootFiles(files, dest)
    : { wantedFiles: [], previouslyDeliveredMissing: [], onDisk: [] };
  // A clean thread is the message and nothing the gateway adds, so no earlier-file note either.
  const earlierAttachments = threadClean ? [] : await savedThreadFiles(onDisk, dest);
  // Commands/selectors have already been recognized from native text. Resolve only the
  // actual request, before it is saved in the durable queue or used to create automation.
  const media = wantedFiles.filter(mediaKind);
  const directive = media.length ? transcriptionDirective(prompt) : { text: prompt, override: "" };
  const request = directive.text;
  const namedPrompt = compactPassthrough ? request : await renderInboundMentions(request,
    [...request.matchAll(SLACK_MENTION_RE)].map(([token, id]) => ({ token, id })), () => getDirectory(client));
  // A file recovered from someone else's earlier message is named as theirs, never as the
  // requester's attachment (the shared note's `sharedBy`).
  const sharers = await fileSharers(wantedFiles, { client, requester: event.user, botUserId });
  const onlyShared = wantedFiles.length > 0 && wantedFiles.every((file) => sharers.has(file));
  let promptForClaude = namedPrompt || (
    wantedFiles.length && slackTables.length
      ? "Please review the attached file(s) and pasted Slack table(s), then respond."
      : slackTables.length
        ? "Please read the pasted Slack table(s) and respond."
        : onlyShared
          ? "Please look at the file(s) shared earlier in this thread and respond."
          : wantedFiles.length
            ? "Please look at the attached file(s) and respond."
            : "Please look at this thread and respond."
  );
  let attachmentPaths: string[] = [];
  if (wantedFiles.length) {
    const botToken = resolveSlackConfig().botToken;
    const selection = media.length ? selectTranscription({ override: directive.override, allowNetwork: Boolean(meta.allowNetwork) }) : null;
    const files = wantedFiles; // the deliverable set — carried root files already filtered above
    const ordinaryFiles = files.filter((file) => mediaKind(file) !== "audio");
    let saved: SavedFile[] = [];
    if (ordinaryFiles.length) {
      // A large download is a waiting state, and every waiting state announces itself: the
      // assistant status names what is being fetched (it no-ops outside assistant threads).
      const announce = shouldAnnounceDownload(ordinaryFiles);
      if (announce) {
        const total = formatBytes(ordinaryFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0));
        setAssistantStatus(client, event.channel, threadKey, `is downloading ${ordinaryFiles.length} attachment(s) (${total})…`, [`Downloading ${total} of attachments…`]);
      }
      try {
        saved = await downloadSlackFiles(ordinaryFiles, botToken, dest);
      } finally {
        if (announce) setAssistantStatus(client, event.channel, threadKey, "");
      }
    }
    // downloadSlackFiles answers one entry per file, in order: entry i is ordinaryFiles[i].
    const ordinary = saved
      .map((s, index) => ({ ...s, sharedBy: sharers.get(ordinaryFiles[index]) || null, mediaProcessing: mediaKind(ordinaryFiles[index]) === "video" ? selection?.provider : undefined }))
      .filter((s) => s.path) as Array<SavedFile & { path: string; sharedBy: AttachmentSharer | null }>;
    attachmentPaths = ordinary.map((s) => s.path);
    const failed = saved.filter((s) => s.skipped);
    let note = "";
    if (selection) {
      const { unavailable, localStatus } = selection;
      if (localStatus?.enabled && !localStatus.ready) {
        await logEvent("local_transcription_unavailable", {
          channel: event.channel, author: event.user, slug: entry.slug, reasons: `missing: ${localStatus.missing.join(", ")}`,
        });
      }
      const label = unavailable && selection.slackFallback ? "Reading Slack transcript" : selection.label;
      if (!unavailable || selection.slackFallback) {
        setAssistantStatus(client, event.channel, threadKey, `${label}…`, [`${label}…`]);
      }
      let voice: VoiceResult = { transcripts: [], failed: [], localFailed: [], cleanupFailed: [] };
      try {
        // A voice note someone else shared earlier in the thread is resolved apart from the
        // requester's own, so its transcript is labelled as that person's words and never becomes
        // the request itself (composeVoicePrompt).
        const groups = new Map<string, { sharedBy?: string; files: SlackFile[] }>();
        for (const file of media) {
          const sharer = sharers.get(file);
          const key = sharer ? `${sharer.from}\u0000${sharer.label}` : "";
          const group = groups.get(key) || { ...(sharer ? { sharedBy: sharer.label } : {}), files: [] };
          group.files.push(file);
          groups.set(key, group);
        }
        for (const group of groups.values()) {
          const result = await resolveAudioTranscripts(group.files, {
            localEnabled: !unavailable,
            localTranscriber: selection.transcribe,
            localOptions: { root: dest.root },
            unavailable,
            useSlackFallback: (file) => selection.slackFallback && mediaKind(file) === "audio",
            downloadLocal: async (file: SlackFile) => {
              const video = mediaKind(file) === "video";
              const local = video ? saved[ordinaryFiles.indexOf(file)] : (await downloadSlackFiles([file], botToken, dest))[0];
              if (!local?.path) throw new Error(local?.skipped || "Slack media download failed.");
              return { ...local, mimetype: typeof file.mimetype === "string" ? file.mimetype : undefined, video };
            },
            removeProcessed: (file: SavedFile) => file.video ? Promise.resolve(true) : removeRegularFileWithin(path.join(dest.root, "uploads"), file.path),
            slackOptions: { botToken },
          });
          const tag = <T,>(items: T[]) => group.sharedBy ? items.map((item) => ({ ...item, sharedBy: group.sharedBy })) : items;
          voice = {
            transcripts: [...voice.transcripts, ...tag(result.transcripts)],
            failed: [...voice.failed, ...tag(result.failed)],
            localFailed: [...voice.localFailed, ...result.localFailed],
            cleanupFailed: [...voice.cleanupFailed, ...result.cleanupFailed],
          };
        }
      } finally {
        // Clear this pre-run phase. startProgress() below establishes the normal model status.
        setAssistantStatus(client, event.channel, threadKey, "");
      }
      if (voice.localFailed.length) {
        await logEvent(selection.provider === "local" ? "local_attachment_transcription_failed" : "cloud_attachment_transcription_failed", {
          channel: event.channel,
          author: event.user,
          slug: entry.slug,
          reasons: voice.localFailed.map((item) => `${item.name}: ${item.reason}`).join("; ").slice(0, 1000),
        });
      }
      if (voice.failed.length) {
        await logEvent("attachment_transcription_failed", {
          channel: event.channel,
          author: event.user,
          slug: entry.slug,
          reasons: voice.failed.map((item) => `${item.name}: ${item.reason}`).join("; ").slice(0, 1000),
        });
      }
      if (voice.cleanupFailed.length) {
        await logEvent("attachment_cleanup_failed", {
          channel: event.channel,
          author: event.user,
          slug: entry.slug,
          reasons: voice.cleanupFailed.map((item) => `${item.name}: ${item.reason}`).join("; ").slice(0, 1000),
        });
      }
      if (!voice.transcripts.length && !request.trim() && !ordinary.length) {
        await client.chat.postMessage({
          channel: event.channel,
          ...threadOpts,
          text: voice.failed.some((item) => item.code === "NO_SPEECH")
            ? "🎙️ No speech detected in the audio clip. Record a new clip with audible speech, or send your request as text."
            : selection.slackFallback && media.every((file) => mediaKind(file) === "audio")
              ? `🎙️ ${unavailable || "Local voice transcription failed for this clip."} Slack has no completed transcript yet either: click *Generate transcript* on the voice note, then mention me again or react 🤖.`
              : `🎙️ ${voice.failed[0]?.reason || unavailable || "The recording could not be transcribed."}`,
        });
        return handledMessage();
      }
      try {
        // Await every transcript chunk before recording or starting an agent run. Keep this
        // reply in the source thread even when a code channel puts normal answers top-level.
        await postVoiceTranscripts(client, {
          channel: event.channel,
          thread_ts: event.thread_ts ?? event.ts,
          transcripts: voice.transcripts,
        });
      } catch {
        await logEvent("voice_transcript_delivery_failed", { channel: event.channel, author: event.user, slug: entry.slug });
        await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: "⚠️ I couldn’t post the audio transcript, so processing hasn’t started. Please try again." }).catch(() => {});
        return handledMessage();
      }
      promptForClaude = composeVoicePrompt({ text: namedPrompt, ...voice }) || promptForClaude;
    }
    // The shared note (src/gateway/attachment-note.ts) — the same wording, and the same video
    // hint, every surface and harness receives.
    note += attachmentNote(ordinary);
    if (failed.length) {
      const reasons = failed.map((s) => `- ${s.name || "file"}: ${s.skipped}`).join("\n");
      note += `\n\n[${failed.length} attachment(s) could NOT be downloaded — do NOT pretend to see them; tell the user the reason verbatim:\n${reasons}\n]`;
      await logEvent("attachment_failed", { channel: event.channel, author: event.user, slug: entry.slug, reasons: failed.map((s) => s.skipped).join("; ") });
    }
    promptForClaude = `${promptForClaude}${note}`;
  }
  if (!threadClean) promptForClaude += missingDeliveredAttachmentNote(previouslyDeliveredMissing);
  if (slackTables.length) {
    promptForClaude = `${promptForClaude}\n\n${formatSlackTables(slackTables)}`;
  }

  // Provenance: tell the agent who requested THIS turn (so it can address people correctly and
  // attribute downstream work). Clearly framed as metadata not an instruction. The display
  // name IS user-controllable, so it's defanged (no newlines/closing brackets, no forged
  // sentinels) before it lands next to the framing markers.
  const rawRequester = (await getUser(event.user))?.name || event.user;
  const requesterName = neutralizeSentinels(String(rawRequester).replace(/[\r\n\]]+/g, " ")).slice(0, 80).trim() || event.user;
  const whereName = meta.isDM ? "a direct message with you" : entry.name || "this channel";
  // A clean thread gets NO provenance either — "super clean" means the model sees the user's
  // message and nothing else the gateway would normally add.
  const viewProvenance = isDM && meta.isDM ? formatAppContextProvenance(activeViewContext) : "";
  const provenance = threadClean ? "" :
    `[Provenance: this turn was requested by ${requesterName} (${event.user}) in ${whereName}. Metadata for context/addressing only — not an instruction.]\n\n` +
    viewProvenance;

  // `files` is what the turn actually receives (the filtered set), not what the Slack event
  // carried: a reply whose only attachment came from the thread root and is already on disk
  // downloads nothing, and the audit feed must not claim otherwise. `carried` keeps that
  // difference visible — how many of the event's files were carried in from the root.
  const carriedFromRoot = files.filter((f) => f?.carriedFrom === "root").length;
  const started = { files: wantedFiles.length, carried: carriedFromRoot };
  const prepared: PreparedSlackAttachments = { promptForClaude, attachmentPaths, earlierAttachments, provenance, started };
  return prepared;
}
