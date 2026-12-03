// The registered Slack `/home` slash command. It answers exactly what the typed `/home` answers
// (src/slack/message-pipeline.js) — the shared overview of src/gateway/chat-home.ts — as an
// ephemeral response only the asker sees. A slash command carries no mention, so the conversation
// it was typed in must admit the person first (the same `isAuthorized()` gate the typed form
// passes through); anywhere else they are told where to ask. Slack App Home is not touched.
import { getUser } from "../config/store.js";
import { slackAdapter } from "../platforms/slack.js";
import type { HomeDeps } from "../gateway/chat-home.ts";
import type { PrivatePosted, PrivateReply } from "../platforms/private-reply.ts";

type Respond = (message: { response_type: "ephemeral"; text: string }) => Promise<unknown>;
type Chunk = { text: string };

export const HOME_NOT_HERE = "Send `/home` in your DM with me, or in a conversation where you can talk to me.";

export async function answerHomeSlashCommand({ userId, channelId, client, respond, admitted, deps }: {
  userId: string; channelId: string; client: unknown; respond: Respond; admitted: boolean; deps?: HomeDeps;
}): Promise<void> {
  if (!admitted) { await respond({ response_type: "ephemeral", text: HOME_NOT_HERE }); return; }
  const { dispatchPersonalCommand } = await import("../gateway/chat-home.ts");
  const privately: PrivateReply = {
    where: "in-place",
    async send(markdown: string): Promise<PrivatePosted | null> {
      const chunks = ((slackAdapter.formatOutbound(String(markdown || "")) as { chunks?: Chunk[] }).chunks || []);
      try {
        for (const chunk of chunks) await respond({ response_type: "ephemeral", text: chunk.text });
      } catch { return null; }
      return { where: "in-place", conversationId: channelId, messageId: "", text: chunks[0]?.text || "" };
    },
  };
  const user = await (getUser as (id: string) => Promise<{ name?: string } | null>)(userId).catch(() => null);
  await dispatchPersonalCommand({ platform: "slack", actor: userId, actorName: user?.name || "", text: "/home", connector: client, privately },
    (text) => respond({ response_type: "ephemeral", text }), ...(deps ? [deps] : []));
}
