// Hub threads: one place per channel for everything a person said or sent there from a call or a
// chat with the agent.
//
// A person works with several conversations at once from a voice call, from their direct message
// with the agent, or from a thread in a channel. The requests themselves go into the threads they
// are for (under the person's name, with a link back here); the HUB collects the rest for that
// channel — what was said, what was sent where, how each request ended — so the person finds the
// whole session for a channel in one thread instead of scattered across every thread it touched.
//
// One hub per (session, channel): a call or a chat that returns to a channel continues in the
// hub it opened there. The session key is the call's id or the chat's own thread. Chat-system
// neutral: the hub is opened and linked through the conversation service, whose surfaces own the
// wire format.
import { getDb } from "../db/index.js";
import type { ConversationService, Person } from "./conversations.ts";

export type HubKind = "call" | "chat";
export type Hub = { channelId: string; threadKey: string; link: string; created: boolean };
type Row = { thread_key: string } | null | undefined;
export type HubStore = {
  get(session: string, channelId: string): Row;
  put(row: { session: string; channelId: string; threadKey: string; ownerId: string; kind: HubKind; createdMs: number }): void;
};

export function databaseHubStore(): HubStore {
  return {
    get: (session, channelId) => getDb().prepare("SELECT thread_key FROM conversation_hubs WHERE session_key=? AND channel_id=?").get(session, channelId) as Row,
    put: ({ session, channelId, threadKey, ownerId, kind, createdMs }) => {
      getDb().prepare("INSERT OR IGNORE INTO conversation_hubs(session_key,channel_id,thread_key,owner_id,kind,created_ms) VALUES(?,?,?,?,?,?)")
        .run(session, channelId, threadKey, ownerId, kind, createdMs);
    },
  };
}

/** The session key of a chat: the thread the person is chatting in. */
export const chatSession = (channelId: string, threadKey: string) => `chat:${channelId}:${threadKey}`;
/** The session key of a voice call. */
export const callSession = (callId: string) => `call:${callId}`;

export function createHubs({ service, store = databaseHubStore(), now = Date.now }: { service: Pick<ConversationService, "openNote" | "link">; store?: HubStore; now?: () => number }) {
  // Two requests sent at once into the same channel open ONE hub.
  const opening = new Map<string, Promise<Hub>>();

  /** The session's hub in this channel; opened with `intro` (Markdown) the first time. `actor` is
   *  the account admitted to the channel: the hub is in their Activity list. */
  async function ensure(actor: Person, { session, kind, channelId, slug, intro, title }:
    { session: string; kind: HubKind; channelId: string; slug: string; intro: string; title: string }): Promise<Hub> {
    const key = `${session}\u0000${channelId}`;
    const pending = opening.get(key);
    if (pending) return { ...(await pending), created: false };
    const work = (async (): Promise<Hub> => {
      const row = store.get(session, channelId);
      if (row?.thread_key) return { channelId, threadKey: row.thread_key, link: await service.link(actor, channelId, row.thread_key), created: false };
      const threadKey = await service.openNote(actor, { channelId, slug, markdown: intro, title });
      store.put({ session, channelId, threadKey, ownerId: actor.userId, kind, createdMs: now() });
      return { channelId, threadKey, link: await service.link(actor, channelId, threadKey), created: true };
    })();
    opening.set(key, work);
    try { return await work; } finally { opening.delete(key); }
  }

  /** The session's hub in this channel, when it has one. */
  function find(session: string, channelId: string) {
    const row = store.get(session, channelId);
    return row?.thread_key ? row.thread_key : "";
  }

  return { ensure, find };
}

export type Hubs = ReturnType<typeof createHubs>;
