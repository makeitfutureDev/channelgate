// What a chat system must provide for a person to work with their own conversations from
// somewhere else: a voice call, their direct message with the agent, the Activity page.
//
// The gateway core (src/gateway/conversations.ts) knows only this contract. Each chat system
// implements it once, next to its own transport, and registers it here. A chat system without
// a registered surface is refused by the core with a plain message; nothing falls back to Slack.
import { slackConversationSurface } from "../slack/conversation-surface.ts";

export type SurfaceClient = unknown;

export interface PersonAccess {
  user: { approved?: boolean; isAdmin?: boolean; name?: string; [field: string]: unknown };
  unavailable?: boolean;
  /** True when this person may open the conversation (and, when given, that thread) right now. */
  allows(entry: { channelId: string; [field: string]: unknown } | null | undefined, threadKey?: string): Promise<boolean> | boolean;
}

export interface ConversationRow {
  channel_id: string; thread_ts: string; title?: string; channelName?: string; status?: string;
  last_message_ms?: number; isDM?: boolean;
}

export interface ThreadMessage { ts: string; from: string; text: string }

export interface DoneResult { done: boolean; alreadyDone?: boolean; markerPending?: boolean; title?: string }

export interface ConversationSurface {
  /** The Activity page's access rule for one person. */
  access(client: SurfaceClient, userId: string): Promise<PersonAccess>;
  /** The person's own conversations: the Activity page's list, never wider. */
  snapshot(client: SurfaceClient, userId: string, requested: { filter?: string; search?: string; pageSize?: number }): Promise<{ rows?: ConversationRow[]; unavailable?: boolean }>;
  /** The most recent messages of one thread, oldest first; `from` is "agent" or a person id. */
  readThread(client: SurfaceClient, channelId: string, threadKey: string, options?: { limit?: number; botUserId?: string }): Promise<ThreadMessage[]>;
  /** Markdown to this chat system's own message markup. */
  format(markdown: string): string;
  /** A conversation id as this surface hands it out: "<channel>:<thread>", or null. */
  parseId(id: string): { channelId: string; threadKey: string } | null;
  /** The live progress card of a turn; null when the surface shows none. */
  progress(view: unknown, client: SurfaceClient, channelId: string, threadKey: string, options: Record<string, unknown>): any;
  /** Post a finished turn's answer in the thread. */
  deliver(client: SurfaceClient, args: { channel: string; threadKey: string; result: unknown; footer?: boolean }): Promise<unknown>;
  directory(client: SurfaceClient): Promise<unknown>;
  /** Record a request posted on a person's behalf as that person's own message in the thread. */
  recordRequest(client: SurfaceClient, args: { channelId: string; threadKey: string; messageId: string; userId: string; assertCurrent?: () => void }): Promise<boolean>;
  /** Remember who started a thread whose first message the gateway posted for them. */
  indexOpenedThread(client: SurfaceClient, args: { channelId: string; slug: string; threadKey: string; creatorId: string; botUserId?: string; title: string }): Promise<void>;
  /** Mark a thread Done for its starter, with every access check re-run. */
  markDone(client: SurfaceClient, args: { channelId: string; threadKey: string; userId: string; assertCurrent?: () => void }): Promise<DoneResult>;
  /** A link a person can open to reach the thread; "" when the surface has none. */
  link(client: SurfaceClient, channelId: string, threadKey: string): Promise<string>;
  /** Optional: the name and picture a request posted for this person is shown under, or null
   *  when the chat system cannot post under a person's name (then the plain line names them). */
  persona?(client: SurfaceClient, userId: string, name: string): Promise<{ username: string; iconUrl?: string } | null>;
  /** The saved-answer record for a turn's final reply (see gateway/turn-answer.ts). */
  answer(args: { access: "voice" | "delegated"; channelId: string; threadKey: string; authorId: string; slug: string; isDM: boolean; workspaceId?: string; botUserId?: string; preview?: boolean; text: string; footer?: string }): any;
}

const REQUIRED = ["access", "snapshot", "readThread", "format", "parseId", "progress", "deliver", "directory", "recordRequest", "indexOpenedThread", "markDone", "link", "answer"] as const;
const surfaces = new Map<string, ConversationSurface>();

export function registerConversationSurface(platform: string, surface: ConversationSurface) {
  for (const name of REQUIRED) if (typeof surface?.[name] !== "function") throw new Error(`conversation surface ${platform} is missing ${name}()`);
  surfaces.set(platform, Object.freeze({ ...surface }));
}

export function hasConversationSurface(platform: string) { return surfaces.has(platform); }

export function conversationSurface(platform: string): ConversationSurface {
  const surface = surfaces.get(platform);
  if (!surface) throw Object.assign(new Error(`Working with conversations from elsewhere is not available on ${platform} yet.`), { status: 501, code: "surface_unavailable" });
  return surface;
}

registerConversationSurface("slack", slackConversationSurface);
