// The Slack membership events: member_left_channel and member_joined_channel, and the pending
// @mention a join answers. Moved out of src/slack/app.js, which registers them through register()
// at the place the inline registrations stood (test/slack-app-registrations.test.ts pins that order).
import type { App } from "@slack/bolt";
import {
  defaultChannelMeta as defaultChannelMetaJs, getChannelEntry, getChannelMeta, getUsers, patchChannelMeta, upsertChannelEntry,
} from "../../config/store.js";
import { applyChannelTemplate, getDefaultChannelAccess } from "../../config/settings.js";
import { channelAccessOf } from "../../config/channel-settings.ts";
import { seedNamedMembers } from "../../config/named-members.ts";
import { ensureChannelFolder } from "../../gateway/folders.js";
import { getSessionMap } from "../../gateway/sessions.js";
import { readBotMemberships } from "../bot-membership.js";
import { handleBotJoinedChannel, handleMemberLeftChannel as handleMemberLeftChannelJs, invalidateConversationMembers } from "../members.js";
import {
  abortRunsInChannel, mentionsBot, processMessageEvent, resolveConversation, syncAllowedFromMembers,
} from "../message-pipeline.js";

interface MembershipEvent { user: string; channel: string; channel_type?: string }
interface HistoryMessage {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts?: string;
  thread_ts?: string;
  files?: unknown;
  blocks?: unknown;
  attachments?: unknown;
}
interface MembershipClient {
  conversations: { history: (request: { channel: string; oldest: string; limit: number }) => Promise<{ messages?: HistoryMessage[] }> };
  chat: { postMessage: (message: { channel: string; text: string }) => Promise<unknown> };
}
interface MembershipArgs { event: MembershipEvent; client: MembershipClient }
// The untyped JavaScript these handlers call, with the arguments they are given here: a channel's
// default record takes the conversation facts resolveConversation read (platform included when
// known), and the departure handler takes the bot's id beside its store functions.
const defaultChannelMeta = defaultChannelMetaJs as (facts: { channelId: string; name?: unknown; type?: unknown; isDM?: unknown; platform?: unknown })
  => ReturnType<typeof defaultChannelMetaJs>;
const handleMemberLeftChannel = handleMemberLeftChannelJs as (event: MembershipEvent, deps: Record<string, unknown>) => Promise<boolean>;

/** The two events that tell an app it left a conversation itself (see register()). */
export const BOT_LEFT_EVENTS = ["channel_left", "group_left"] as const;
interface BotLeftEvent { channel: string; event_ts?: string; actor_id?: string }
/** A "you left" event as the departure it is: the bot's, from the conversation the event names. */
export function botLeft(args: { event: BotLeftEvent }, botUserId: string): MembershipArgs {
  return { ...args, event: { ...args.event, user: botUserId } } as unknown as MembershipArgs;
}

/** What the membership handlers need from src/slack/app.js connectAndWire. */
export interface MembershipDeps {
  botUserId: string;
  teamId: string;
  // app.js syntheticChannelType: the kind a synthetic event may claim (only a DM is certain).
  channelTypeOf: (channelId: string) => string | undefined;
}

// Slack's "mention a bot that isn't in the channel → invite it" flow drops the original message:
// the "@bot alive?" that triggered the invite was posted BEFORE we were a member, so it never
// arrived as a `message` event and would otherwise go unanswered. On join we scan the channel's
// very recent history for that pending @mention and answer it (once, the most recent one) so a
// tag that pulls the bot into a channel gets a reply. Bounded by a short window so a later re-join
// never resurrects an old mention, and skipped if we already own that thread (a session exists).
const JOIN_PENDING_MENTION_WINDOW_MS = 15 * 60 * 1000;
export async function answerPendingJoinMention(client: MembershipClient, channelId: string, deps: MembershipDeps): Promise<void> {
  const { botUserId, teamId } = deps;
  try {
    const oldest = String((Date.now() - JOIN_PENDING_MENTION_WINDOW_MS) / 1000);
    const r = await client.conversations.history({ channel: channelId, oldest, limit: 20 });
    // history is newest-first — the first real message that @mentions us is the one to answer.
    const target = (r.messages ?? []).find(
      (m) =>
        m.type === "message" &&
        !m.bot_id &&
        m.user &&
        m.user !== botUserId &&
        [undefined, "file_share", "thread_broadcast"].includes(m.subtype) &&
        mentionsBot(m.text, botUserId)
    );
    if (!target) return;
    // Don't re-answer a thread we already engaged (guards a leave/re-join within the window).
    const entry = await getChannelEntry(channelId);
    if (entry) {
      const sess = await getSessionMap(entry.slug).catch(() => ({})) as Record<string, unknown>;
      if (sess[(target.thread_ts ?? target.ts) as string]) return;
    }
    console.log(`[slack] answering pending @mention on join in ${channelId} (ts ${target.ts})`);
    await processMessageEvent(
      {
        channel: channelId,
        channel_type: deps.channelTypeOf(channelId),
        user: target.user,
        text: target.text || "",
        ts: target.ts,
        thread_ts: target.thread_ts,
        files: target.files,
        blocks: target.blocks,
        attachments: target.attachments,
      },
      client,
      { botUserId, teamId, bypassMention: true }
    );
  } catch (e) {
    console.error("[slack] pending join-mention scan failed:", (e as Error).message);
  }
}

async function onMemberLeft({ event }: MembershipArgs, { botUserId }: MembershipDeps): Promise<void> {
  invalidateConversationMembers(event.channel);
  try {
    if (await handleMemberLeftChannel(event, { botUserId, getChannelEntry, patchChannelMeta, ensureChannelFolder })) {
      if (event.user === botUserId) {
        const entry = await getChannelEntry(event.channel);
        if (entry) abortRunsInChannel(event.channel, entry.slug, event.user);
      }
      console.log(`[slack] processed departure of ${event.user} from ${event.channel}`);
    }
  } catch (e) {
    console.error("[slack] member_left_channel error:", (e as Error).message);
  }
}

// The bot itself joined: register the channel (only while it is still a member), provision its
// folder and named members, then answer the @mention that invited it.
async function onBotJoined({ event, client }: MembershipArgs, deps: MembershipDeps): Promise<void> {
  const joined = await handleBotJoinedChannel(event, {
    patchChannelMeta,
    initialize: async () => {
      // A delayed/retried join event is historical evidence. Require current membership
      // before restoring configuration, including after snapshot recovery of a missed leave.
      if (!(await readBotMemberships(client)).has(event.channel)) return null;
      const info = await resolveConversation(client, { channel: event.channel, channel_type: event.channel_type });
      const entry = await upsertChannelEntry(event.channel, info);
      const initialMeta = applyChannelTemplate(defaultChannelMeta({ channelId: event.channel, ...info }));
      if (!initialMeta.isDM) initialMeta.access = getDefaultChannelAccess();
      return { entry, initialMeta };
    },
    provision: async (entry: { slug: string }, meta: unknown) => {
      await ensureChannelFolder(entry.slug, meta);
      await syncAllowedFromMembers(client, event.channel, entry.slug, meta);
    },
  });
  if (joined) await answerPendingJoinMention(client, event.channel, deps);
}

// Someone else joined: an approved person joining a channel whose access policy is `approved` is
// added to its named members.
async function onPersonJoined({ event }: MembershipArgs): Promise<void> {
  const entry = await getChannelEntry(event.channel);
  if (!entry) return;
  const users = await getUsers() as Record<string, { approved?: boolean } | undefined>;
  if (!users[event.user]?.approved) return; // only MakeItFuture users
  const meta = await getChannelMeta(entry.slug);
  if (!meta || (meta.allowedUsers || []).includes(event.user)) return;
  if (channelAccessOf(meta) !== "approved") return; // restrictive channel — don't auto-add
  // The shared seed decides again inside the write (config/named-members.ts): the policy and
  // the person's approval as stored at that instant, so a join that races a narrowing or an
  // un-approval adds nobody.
  const seeded = await seedNamedMembers(entry.slug, [event.user]);
  if (!seeded) return;
  await ensureChannelFolder(entry.slug, seeded.meta);
  console.log(`[slack] ${entry.slug}: added joining MakeItFuture member ${event.user}`);
}

export function register(app: App, deps: MembershipDeps) {
  app.event("member_left_channel", (args) => onMemberLeft(args as unknown as MembershipArgs, deps));
  // The bot's OWN removal: Slack sends member_left_channel to a conversation's members, which a
  // removed app no longer is, and tells the app itself with channel_left (a public channel) or
  // group_left (a private one). Both name the conversation only, so the one who left is the bot.
  // Without them a removal was noticed by the membership sweep alone, up to five minutes later.
  for (const name of BOT_LEFT_EVENTS) {
    app.event(name, (args) => onMemberLeft(botLeft(args as unknown as { event: BotLeftEvent }, deps.botUserId), deps));
  }

  // When the bot is added to a channel, seed that channel's allowedUsers with its current
  // MakeItFuture members. When a MIF member later joins, add just them. Non-MIF members are
  // never added (only approved users on the MakeItFuture list).
  app.event("member_joined_channel", async (args) => {
    const { event, client } = args as unknown as MembershipArgs;
    invalidateConversationMembers(event.channel);
    try {
      if (event.user === deps.botUserId) await onBotJoined({ event, client }, deps);
      else await onPersonJoined({ event, client });
    } catch (e) {
      if ((e as { code?: string })?.code === "license_registration_limit") {
        await client.chat.postMessage({ channel: event.channel, text: (e as Error).message });
        return;
      }
      console.error("[slack] member_joined_channel error:", (e as Error).message);
    }
  });
}
