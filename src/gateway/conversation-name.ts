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

import { patchChannelMeta } from "../config/store.js";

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
