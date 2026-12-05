// Slack's registered slash commands `/model`, `/license` and `/effort`. They reach the typed
// commands of the registry (src/gateway/commands.ts) — the same grammar and the same handlers as
// `@agent /model …` typed in a thread and as the commands on every other chat system — and
// answer with an ephemeral response only the asker sees.
//
// A slash command carries no message, so nothing admitted its author yet: the gate a message
// passes (gateway/message-flow.ts checkMessageAdmission: may this person talk here, and is the
// thread a sudo thread only admins may touch) runs here first, and again inside the settings
// layer before anything is planned or written (CommandContext.admission).
//
// A slash command payload rarely names a thread (Slack's clients run slash commands at the top of
// a conversation; in a thread people type `@agent /effort high`). With `thread_ts` the command is
// about that thread, exactly as the typed form is. Without it there is no session: a bare
// `/model` opens the wizard, a bare `/license` or `/effort` shows the conversation's default, the
// word `channel` changes that default, and a value without the word answers how to say which of
// the two is meant.
import { getChannelMeta } from "../config/store.js";
import { codeChannelReplyTarget, isCodeChannelMeta } from "../gateway/code-channels.js";
import { COMMANDS } from "../gateway/commands.ts";
import { checkMessageAdmission } from "../gateway/message-flow.ts";
import type { RuntimeCommand } from "../gateway/runtime-commands.ts";
import { slackCommandReplyText, typedText } from "./command-replies.ts";
import { ensureRegistered, ensureUserKnown, threadLane } from "./message-pipeline.js";
import { modelWizardScopeBlocks, modelWizardText } from "./model-wizard.js";

type Meta = Record<string, unknown>;
type Respond = (message: { response_type: "ephemeral"; text: string; blocks?: unknown[] }) => Promise<unknown>;
export type RuntimeSlashPayload = { channel_id: string; user_id: string; text?: string; thread_ts?: string };

export const RUNTIME_NOT_APPROVED = "You're not approved to change runtime settings here.";
export const RUNTIME_SUDO_THREAD = "This is a sudo thread. Only organization admins can change what it runs on.";

export async function answerRuntimeSlashCommand(name: RuntimeCommand, { command, client, respond, channelType }: {
  command: RuntimeSlashPayload; client: unknown; respond: Respond; channelType: string;
}): Promise<void> {
  const channelId = command.channel_id, userId = command.user_id;
  const { entry, meta } = await ensureRegistered(client, { channel: channelId, user: userId, channel_type: channelType }) as { entry: { slug: string }; meta: Meta };
  await ensureUserKnown(client, userId);
  const threadTs = String(command.thread_ts || "");
  // A code channel is one session whatever thread a person used; elsewhere the session is the
  // thread the command was typed in, when Slack named one.
  const sessionKey = isCodeChannelMeta(meta) ? String(codeChannelReplyTarget(command).threadKey) : threadTs;
  const admit = async (record: Meta) => {
    const admission = await checkMessageAdmission({ actorId: userId, isDM: Boolean(record.isDM), meta: record, slug: entry.slug, threadKey: sessionKey });
    if (admission.denial === "unauthorized") throw new Error(RUNTIME_NOT_APPROVED);
    if (admission.denial) throw new Error(RUNTIME_SUDO_THREAD);
    return admission;
  };
  const ephemeral = (text: string, blocks?: unknown[]) => respond({ response_type: "ephemeral", text, ...(blocks ? { blocks } : {}) });
  let author: Awaited<ReturnType<typeof admit>>;
  try { author = await admit(meta); } catch (error) { await ephemeral(error instanceof Error ? error.message : String(error)); return; }

  await COMMANDS.dispatch({ name, arg: typedText(String(command.text || "")).trim() }, {
    intake: "slack-pipeline", channelId, slug: entry.slug, sessionKey, actor: userId, isAdmin: author.authorIsAdmin, meta,
    nativeRuntimePicker: true,
    lane: sessionKey ? threadLane(client, { channelId, slug: entry.slug, threadKey: sessionKey, actor: userId }) : null,
    // Asked again by the settings layer before it plans and before it writes, on the record stored then.
    admission: async () => { await admit(((await getChannelMeta(entry.slug)) as Meta | null) || meta); },
  }, async (described) => {
    // The wizard is Slack's own picker for a bare /model; with a thread it offers "just this thread" too.
    if (described.kind === "model-picker") {
      await ephemeral(modelWizardText(meta), modelWizardScopeBlocks({ threadTs, meta }));
      return;
    }
    const text = slackCommandReplyText(described);
    if (text) await ephemeral(text);
  });
}
