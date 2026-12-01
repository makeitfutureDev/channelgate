// An answer meant for ONE person, asked for in a conversation others may read (`/home`,
// `/pending`). Where it lands is a declared fact of the surface (`privateReplies`,
// src/platforms/contract.js), never a comparison of platform ids:
//   • asked in the person's own direct message → answered right there;
//   • "ephemeral" / "viewer" → in the same conversation and thread, visible only to them;
//   • "direct-message" → in their 1:1 chat with the bot;
//   • "none" → nowhere: the caller tells them to ask in a direct message instead.
// A delivery that fails never falls back to posting the content where others can read it.
import { qualifyConversationId } from "./ids.js";
import { postNotice as postNoticeJs } from "./notify.js";
import { platformOr, platformSupports } from "./registry.js";

/** Where a private answer lands: the direct message it was asked in, in place for that person only, their 1:1 chat, or nowhere. */
export type PrivateDelivery = "here" | "in-place" | "direct-message" | "none";
/** The first posted message of a private answer: its qualified conversation, id and surface text. */
export type PrivatePosted = { where: PrivateDelivery; conversationId: string; messageId: string; text: string };
export interface PrivateReply {
  readonly where: PrivateDelivery;
  /** Post Markdown (formatted for the surface) privately; null when it could not be delivered privately. */
  send(markdown: string): Promise<PrivatePosted | null>;
}

type Posted = { messageId?: string; conversationId?: string; ephemeral?: boolean } | null | undefined;
type Connector = {
  platform?: string;
  openDm?: (userId: string, options?: { sourceConversationId?: string }) => Promise<string>;
  post: (payload: Record<string, unknown>) => Promise<Posted>;
};
type Message = { platform: string; isDM?: boolean; conversationId: string; rawConversationId: string; threadKey?: string; userId: string };

const postNotice = postNoticeJs as unknown as (target: unknown, options: Record<string, unknown>) => Promise<Posted>;

export function privateDeliveryFor(message: Pick<Message, "platform" | "isDM">): PrivateDelivery {
  if (message.isDM) return "here";
  const mode = platformSupports(message.platform, "privateReplies");
  return mode === "ephemeral" || mode === "viewer" ? "in-place" : mode === "direct-message" ? "direct-message" : "none";
}

export function privateReplyFor(connector: Connector | null | undefined, message: Message, { log = console }: { log?: { warn?: (text: string) => void } } = {}): PrivateReply {
  const where = connector ? privateDeliveryFor(message) : "none";
  const adapter = platformOr(message.platform);
  async function postChunk(text: string, mentions: unknown[], destination: string): Promise<Posted> {
    if (!connector) return null;
    if (where === "in-place") {
      // `ephemeralOnly`: a surface that would otherwise fall back to a public post must not.
      const sent = await connector.post({ conversationId: message.rawConversationId, threadKey: message.threadKey || "", text,
        ...(mentions.length ? { mentions } : {}), ephemeralTo: message.userId, ephemeralOnly: true });
      return sent?.ephemeral === true ? sent : null;
    }
    return postNotice(connector, { conversationId: destination, threadKey: where === "here" ? message.threadKey || "" : "", text, mentions, ownPost: false });
  }
  return {
    where,
    async send(markdown) {
      if (where === "none" || !connector) return null;
      try {
        let destination = message.rawConversationId;
        if (where === "direct-message") {
          destination = await connector.openDm?.(message.userId, { sourceConversationId: message.rawConversationId }) || "";
          if (!destination) return null;
        }
        const chunks = (adapter.formatOutbound(String(markdown || "")).chunks || []) as Array<{ text: string; mentions?: unknown[] }>;
        let first: PrivatePosted | null = null;
        for (const chunk of chunks) {
          const sent = await postChunk(chunk.text, chunk.mentions || [], destination);
          if (!sent) return first;
          first ||= { where, conversationId: qualifyConversationId(message.platform, sent.conversationId || destination), messageId: String(sent.messageId || ""), text: chunk.text };
        }
        return first;
      } catch (error) {
        log.warn?.(`[${message.platform}] private answer could not be delivered: ${(error as Error)?.message || error}`);
        return null;
      }
    },
  };
}
