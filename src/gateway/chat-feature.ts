// Authorized chat entry points supply actor and conversation identity. The caller's reply
// function retains its native address, formatting, chunking and quoted-message bookkeeping.
import { runApprovedHarnessesCommand } from "./approved-harnesses.js";
import { activeAgentMail, AgentMailError, parseAskDirective } from "./agent-mail.js";
import { platformSupports } from "../platforms/registry.js";
import { logEvent } from "../util/logger.js";
import { PERSONAL_COMMAND } from "./personal-commands.ts";
import type { PrivateReply } from "../platforms/private-reply.ts";
import { requireForegroundOrigin } from "./origins.ts";

type ChatFeatureRequest = { channelId: string; slug: string; actor: string } & (
  | { kind: "harnesses"; arg: string; meta: Record<string, unknown>; isAdmin: boolean; source: "slack-command" | "chat-command" }
  | { kind: "ask"; text: string; threadKey: string; platform: string; usage: string; formatName?: (name: string) => string }
);

async function featureReply(request: ChatFeatureRequest): Promise<string | null> {
  if (request.kind === "harnesses") return runApprovedHarnessesCommand(request);
  const ask = parseAskDirective(request.text);
  if (!ask) return null;
  const mail = activeAgentMail();
  if (!mail) return "Agent messaging is not available on this gateway right now.";
  if (!ask.message) return request.usage;
  const { channelId, slug, actor, threadKey, platform } = request;
  try {
    const sent = await mail.send({ channelId, slug, createdBy: actor, threadKey, to: ask.to,
      message: ask.message, origin: requireForegroundOrigin(platform) });
    const target = sent.to?.name ? (request.formatName?.(sent.to.name) ?? sent.to.name) : sent.to?.slug || ask.to;
    return `💬 Asked the ${target} agent — its replies land here.`;
  } catch (error) {
    if (!(error instanceof AgentMailError)) throw error;
    await logEvent("agent_message_refused", { channel: channelId, author: actor, slug, to: ask.to,
      reason: error.message, directive: true, platform }).catch(() => {});
    return `🚫 Not sent: ${error.message}`;
  }
}

export async function dispatchChatFeature(request: ChatFeatureRequest, reply: (text: string) => Promise<unknown>): Promise<boolean> {
  const text = await featureReply(request);
  if (text === null) return false;
  await reply(text);
  return true;
}

// Ordinary admitted text reaches this entry point on every chat surface. Each feature checks
// its own capability here so adding another text handler requires no transport routing changes.
// `personal` carries what the private personal commands need (`/home`, `/pending`, `/dashboard`,
// `/call`, `/automation`, gateway/chat-home.ts): the live connector and the private reply path for
// this message, and the native thread and quoted message `/automation` finds its post by. A
// surface that passes none gets the "ask in your direct message" answer, never a shared one.
type MessageText = Omit<Extract<ChatFeatureRequest, { kind: "ask" }>, "kind">;
type Personal = { connector?: unknown; privately?: PrivateReply | null; actorName?: string; nativeThreadKey?: string; replyToId?: string };
export async function dispatchMessageText(message: MessageText, reply: (text: string) => Promise<unknown>, personal: Personal = {}): Promise<boolean> {
  if (PERSONAL_COMMAND.test(String(message.text || "").trim())) {
    // Loaded on use: the overview reaches the conversation service and every chat surface.
    const { dispatchPersonalCommand } = await import("./chat-home.ts");
    if (await dispatchPersonalCommand({ platform: message.platform, actor: message.actor, text: message.text,
      conversationId: message.channelId, threadKey: message.threadKey, ...personal }, reply)) return true;
  }
  if (platformSupports(message.platform, "agentDirectory") && await dispatchChatFeature({ ...message, kind: "ask" }, reply)) return true;
  return false;
}
