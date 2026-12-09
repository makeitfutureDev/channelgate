// One rule for every chat system: a conversation's STORED name (channel meta `name`) follows the
// name its platform reports now. Slack (src/slack/message-pipeline.js) and the shared ingest for
// Microsoft Teams and Google Chat (src/platforms/ingest.js) both call this on every registration,
// so a renamed conversation is called by its current name everywhere the meta is read — the
// managed instructions, the seed heading, listings and the run preambles.
//
// The caller passes a name ONLY when the platform actually reported one: a directory lookup that
// failed falls back to a raw conversation id, and adopting that would replace a good name with an
// id. The returned `renamedFrom` is the name the gateway had stored before (possibly ""), handed to
// ensureChannelFolder so an untouched seed written for that name can follow the rename
// (channel-seed.ts); it is undefined when nothing changed.

import { getChannelEntry, getChannelMeta, patchChannelMeta, upsertChannelEntry } from "../config/store.js";
import { logEvent } from "../util/logger.js";

type ChannelMeta = { name?: unknown } & Record<string, unknown>;

export async function adoptConversationName<M extends ChannelMeta>(
  slug: string,
  meta: M,
  currentName: string | null | undefined,
): Promise<{ meta: M; renamedFrom: string | undefined }> {
  const name = typeof currentName === "string" ? currentName.trim() : "";
  if (!name || meta.name === name) return { meta, renamedFrom: undefined };
  const renamedFrom = typeof meta.name === "string" ? meta.name : "";
  const next = ((await patchChannelMeta(slug, () => ({ name }))) as M | null) ?? ({ ...meta, name } as M);
  return { meta: next, renamedFrom };
}

/**
 * The chat system reported that a conversation the gateway knows was renamed (an event, or a
 * listing that carries the current name), with no message to carry it. The registration and the
 * stored meta take the new name, the folder's untouched seed follows it (as a message's rename
 * does) unless the conversation is archived, and `conversation_renamed` is written. Never
 * registers a conversation. True when the name changed.
 */
export async function renameConversation(conversationId: unknown, currentName: unknown, { platform = "", detail = "" }: { platform?: string; detail?: string } = {}): Promise<boolean> {
  const channelId = String(conversationId || "");
  const name = typeof currentName === "string" ? currentName.trim() : "";
  if (!channelId || !name || name === channelId) return false;
  const entry = await getChannelEntry(channelId) as { slug?: string; name?: string } | null;
  if (!entry?.slug) return false;
  const meta = await getChannelMeta(entry.slug) as ChannelMeta | null;
  if (entry.name === name && (!meta || meta.name === name)) return false;
  if (entry.name !== name) await upsertChannelEntry(channelId, { name });
  let renamedFrom: string | undefined = typeof entry.name === "string" ? entry.name : "";
  if (meta) {
    const adopted = await adoptConversationName(entry.slug, meta, name);
    renamedFrom = adopted.renamedFrom ?? renamedFrom;
    if (!adopted.meta.archived) {
      const { ensureChannelFolder } = await import("./folders.js");
      await ensureChannelFolder(entry.slug, adopted.meta, { renamedFrom }).catch((error: Error) => {
        console.warn(`[conversations] ${entry.slug}: folder not refreshed after rename: ${error?.message || error}`);
      });
    }
  }
  await logEvent("conversation_renamed", { channel: channelId, slug: entry.slug, from: renamedFrom || "", to: name, ...(detail ? { detail } : {}), ...(platform ? { platform } : {}) }).catch(() => {});
  return true;
}
