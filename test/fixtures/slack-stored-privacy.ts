// A fake Slack client's privacy answers read from the gateway's own store: what the app's public
// listing (users.conversations) and conversations.info would say if Slack agreed with every stored
// type. Tests whose subject is not the privacy check (src/slack/conversation-privacy.ts) add these
// to their client so a stored public channel stays confirmed public, as it is in Slack.
import { getChannelEntry, listChannels } from "../../src/config/store.js";

type Entry = { channelId: string; type?: string };

export const storedPublicListing = async (): Promise<{ channels: { id: string }[] }> => ({
  channels: ((await listChannels()) as Entry[]).filter((entry) => entry.type === "channel" || entry.type === "C").map((entry) => ({ id: entry.channelId })),
});

export const storedConversationInfo = async ({ channel }: { channel: string }) => {
  const entry = await getChannelEntry(channel) as Entry | null;
  if (!entry) throw new Error("channel_not_found");
  const type = String(entry.type || "");
  return { channel: { id: channel, is_im: type === "im", is_mpim: type === "mpim", is_private: !["channel", "C"].includes(type) } };
};

/** Both answers as client fields, for a fake client that has no `users` or `conversations` of its own. */
export const storedPrivacy = {
  users: { conversations: storedPublicListing },
  conversations: { info: storedConversationInfo },
};

/** Adds the two answers to a fake client that lacks them (its own answers win), and returns it. */
export function withStoredPrivacy<T extends Record<string, any>>(client: T): T {
  const target = client as Record<string, any>;
  target.users = { ...(target.users || {}), conversations: target.users?.conversations || storedPublicListing };
  target.conversations = { ...(target.conversations || {}), info: target.conversations?.info || storedConversationInfo };
  return client;
}
