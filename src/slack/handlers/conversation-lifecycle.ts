// Slack's own changes to a conversation the bot is in: renamed, archived, unarchived or deleted.
// Each becomes the one core change every chat system makes (gateway/conversation-presence.ts and
// gateway/conversation-name.ts), so the dashboard, the run resolver and the scheduler see the
// channel as Slack has it now. The bot stays a member of an archived channel, so without these
// (or the membership sweep in ../bot-membership.js, which reads the same facts every five
// minutes) an archived channel kept its old name and looked live, and the admin page offered it
// beside the channel that replaced it under the same name.
//
// Registered from src/slack/app.js after the membership events (the order is recorded in
// test/fixtures/slack-app-registrations.json). The events need only channels:read and
// groups:read, which the bot already holds; an install whose Slack app has not subscribed to them
// still gets the sweep.
import type { App } from "@slack/bolt";
import { markConversationClosed, markConversationReopened } from "../../gateway/conversation-presence.ts";
import { renameConversation } from "../../gateway/conversation-name.ts";
import { getChannelEntry } from "../../config/store.js";
import { abortRunsInChannel } from "../message-pipeline.js";

/** Renamed: the event carries the conversation and its new name. */
export const RENAME_EVENTS = ["channel_rename", "group_rename"] as const;
/** Archived or deleted in Slack: the event names the conversation only. */
export const CLOSE_EVENTS = ["channel_archive", "group_archive", "channel_deleted", "group_deleted"] as const;
/** Unarchived in Slack. */
export const REOPEN_EVENTS = ["channel_unarchive", "group_unarchive"] as const;
/** Every event this module handles, in registration order. */
export const CONVERSATION_LIFECYCLE_EVENTS = [...RENAME_EVENTS, ...CLOSE_EVENTS, ...REOPEN_EVENTS] as const;

interface RenameEvent { channel?: { id?: unknown; name?: unknown } | string }
interface ConversationEvent { channel?: unknown; event_ts?: unknown }

const slackTime = (ts: unknown): string => {
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : "";
};

export async function onRenamed(event: RenameEvent): Promise<boolean> {
  const channel = typeof event?.channel === "object" && event.channel ? event.channel : null;
  const id = typeof channel?.id === "string" ? channel.id : "";
  const name = typeof channel?.name === "string" && channel.name.trim() ? `#${channel.name.trim()}` : "";
  if (!id || !name) return false;
  return renameConversation(id, name, { platform: "slack", detail: "rename-event" });
}

export async function onClosed(name: string, event: ConversationEvent): Promise<boolean> {
  const id = typeof event?.channel === "string" ? event.channel : "";
  if (!id) return false;
  const closed = await markConversationClosed(id, { platform: "slack", detail: name, at: slackTime(event.event_ts) });
  if (closed) {
    // A turn running there can no longer post its answer: stop it as a removal does.
    const entry = await getChannelEntry(id) as { slug?: string } | null;
    if (entry?.slug) abortRunsInChannel(id, entry.slug, "conversation_archived");
  }
  return closed;
}

export async function onReopened(name: string, event: ConversationEvent): Promise<boolean> {
  const id = typeof event?.channel === "string" ? event.channel : "";
  if (!id) return false;
  return markConversationReopened(id, { platform: "slack", detail: name });
}

const logged = (name: string, work: () => Promise<unknown>) => async () => {
  try { await work(); } catch (error) { console.error(`[slack] ${name} error:`, (error as Error)?.message || error); }
};

export function register(app: App): void {
  for (const name of RENAME_EVENTS) {
    app.event(name, (args) => logged(name, () => onRenamed((args as unknown as { event: RenameEvent }).event))());
  }
  for (const name of CLOSE_EVENTS) {
    app.event(name, (args) => logged(name, () => onClosed(name, (args as unknown as { event: ConversationEvent }).event))());
  }
  for (const name of REOPEN_EVENTS) {
    app.event(name, (args) => logged(name, () => onReopened(name, (args as unknown as { event: ConversationEvent }).event))());
  }
}
