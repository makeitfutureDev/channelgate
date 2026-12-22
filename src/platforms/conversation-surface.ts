// What a chat system must provide for a person to work with their own conversations from
// somewhere else: a voice call, their direct message with the agent, the Activity page.
//
// The gateway core (src/gateway/conversations.ts) knows only this contract. Each chat system
// implements it once, next to its own transport, and registers it here: Slack with its own
// modules, Google Chat and Microsoft Teams with the one implementation for chat systems whose
// threads the gateway indexes itself (./thread-conversation-surface.ts), each handed its own
// roster check. A chat system without a registered surface is refused by the core with a plain
// message; nothing falls back to Slack.
//
// A person may work from one chat system with a conversation in another (their accounts are
// linked by an administrator, src/gateway/person-identities.ts). So no operation here assumes
// the caller's chat client: `connection()` is how the core reaches THIS chat system.
import { slackConversationSurface } from "../slack/conversation-surface.ts";
import { googleChatWorkspaceContext } from "./googlechat/workspace-access.js";
import { teamsWorkspaceContext } from "./msteams/workspace-access.js";
import { createThreadConversationSurface } from "./thread-conversation-surface.ts";
import { platformOfConversation } from "./ids.js";
import type { SavedAnswer } from "../gateway/turn-answer.ts";
import type { BeyondConversation } from "../gateway/conversation-counts.ts";

export type SurfaceClient = unknown;
/** The gateway's own live connection to a chat system. */
export type SurfaceConnection = { client: SurfaceClient; workspaceId?: string; botUserId?: string };
export type PostedMessage = { messageId?: string; threadKey?: string; conversationId?: string } | null | undefined;

export interface PersonAccess {
  user: { approved?: boolean; isAdmin?: boolean; name?: string; [field: string]: unknown };
  unavailable?: boolean;
  /** True when this person may open the conversation (and, when given, that thread) right now. */
  allows(entry: { channelId: string; [field: string]: unknown } | null | undefined, threadKey?: string): Promise<boolean> | boolean;
  /** True when `allows` itself admits only an account in the conversation's LIVE member list,
   *  for every kind of conversation: a page that needs membership then asks nothing more. */
  membersOnly?: boolean;
  /** Where `allows` may admit a conversation anyone in the workspace can join on the gateway's
   *  own rule alone: true when this account is in the conversation's live member list right
   *  now, whatever its kind. A page that shows or changes a conversation's setup asks this as
   *  well (`list` says many conversations are being asked at once). An access with neither this
   *  nor `membersOnly` admits nobody to such a page. */
  member?(entry: { channelId: string; [field: string]: unknown } | null | undefined, options?: { list?: boolean }): Promise<boolean> | boolean;
}

/** Who asks the Activity page's question of a chat system: `ownerId` is the signed-in account (any
 *  of the person's accounts, src/gateway/person-identities.ts); `accountId` and `client`, when the
 *  caller holds them, are the person's account on THIS chat system and the live client to check it
 *  with. `accountId` alone narrows the check to that one account. */
export type ActivityPerson = { ownerId: string; accountId?: string; client?: SurfaceClient };
/** The admitted account and what the check read, or a refusal; `unavailable` says the chat system
 *  could not be asked right now (a refusal all the same). */
export type ActivityAccess =
  | { allowed: true; userId: string; entry?: Record<string, any>; [fact: string]: unknown }
  | { allowed: false; unavailable?: boolean };

export interface ConversationRow {
  channel_id: string; thread_ts: string; title?: string; channelName?: string; status?: string;
  last_message_ms?: number; isDM?: boolean;
}

/** `from` is "agent" (this gateway's own bot only), a person's id, or another app's id or label;
 *  `name` is the sender's display name where the chat system gives one.
 *  `id` is the message's own id as this chat system's posts return it (`messageId`) and `at` when it
 *  was posted (epoch ms), where the chat system gives them: a delegated request's earlier-thread
 *  context is cut at the request's own message (src/gateway/delegated-thread-context.ts). */
export interface ThreadMessage { ts: string; from: string; text: string; name?: string; id?: string; at?: number;
  /** The names of the message's files (never a URL or id), when it has any and the chat system gives them. */
  files?: string[] }

/** A per-router cache of a chat system's thread evidence (see `threadReader`). */
export interface ActivityThreadReader {
  permalink(client: SurfaceClient, channelId: string, threadKey: string): Promise<{ permalink: string }>;
  inspect?(client: SurfaceClient, channelId: string, threadKey: string, options?: { force?: boolean }): Promise<unknown>;
}

export interface DoneResult { done: boolean; alreadyDone?: boolean; markerPending?: boolean; title?: string }

/** A per-account Activity mark on one thread: hidden from this account's list, Later, or Done. */
export type ThreadState = "hidden" | "later" | "done";
/** What a bulk Done pass did: threads marked, left alone (no longer owned, open or allowed), failed. */
export interface BulkDoneResult { marked: number; skipped: number; failed: number }
/** Which of the account's open threads a bulk Done pass covers: one conversation's (`channelId`)
 *  or all of them, never one `keep` holds (the person pinned it). `beforeWrite` re-checks the caller
 *  before each write. */
export interface BulkDoneOptions { channelId?: string; keep?: (row: Record<string, any>) => boolean; beforeWrite?: () => Promise<void> }

export interface ConversationSurface {
  /** The gateway's live connection to this chat system, or null while it is down. */
  connection(): SurfaceConnection | null;
  /** The Activity page's access rule for one account of this chat system. */
  access(client: SurfaceClient, userId: string): Promise<PersonAccess>;
  /** Optional: may this person open the conversation (and, when given, that thread) on the
   *  Activity page right now, as an account of theirs on this chat system? The one rule every
   *  Activity route asks (src/web/activity.js conversationAccess). A chat system whose threads the
   *  gateway indexes itself finds the person's linked accounts here and re-reads the links after
   *  its roster read; one indexed per account needs `accountId` and `client`. Without this method
   *  the Activity page admits nobody to this chat system's conversations. */
  activityAccess?(person: ActivityPerson, channelId: string, threadKey?: string): Promise<ActivityAccess>;
  /** The person's own conversations: the Activity page's list, never wider. It lists at most
   *  `bound` threads (src/gateway/conversation-counts.ts `threadIndexBound`), searches every thread
   *  of the index before that bound applies, and counts the matching threads past it in `beyond`, by conversation
   *  (`beyondTotal` of them, `truncated` when there are any), so `total` is the real number.
   *  `thread` ("<conversation>:<thread>") narrows the read to that one thread. */
  snapshot(client: SurfaceClient, userId: string, requested: { filter?: string; search?: string; pageSize?: number; bound?: number; thread?: string }): Promise<{ rows?: ConversationRow[]; unavailable?: boolean; total?: number; truncated?: boolean; beyond?: BeyondConversation[]; beyondTotal?: number }>;
  /** Optional: every thread the agent took part in within ONE channel that this account may see
   *  (it may see the channel), not only its own — what "search everything in this channel"
   *  reads. `threadKey` narrows it to one thread (is that thread one of the channel's?). Like
   *  `snapshot`, it lists at most `bound` threads, applies the filter, search and `threadKey` to
   *  every thread first, and counts the matches past the bound in `beyond` (`beyondTotal`,
   *  `truncated`; src/gateway/conversation-counts.ts `boundedChannelThreads`), so `total` is the
   *  real number. Without it the core refuses a channel-wide search on this chat system. */
  channelThreads?(client: SurfaceClient, userId: string, channelId: string, requested: { filter?: string; search?: string; pageSize?: number; bound?: number; threadKey?: string }): Promise<{ rows?: ConversationRow[]; unavailable?: boolean; total?: number; truncated?: boolean; beyond?: BeyondConversation[]; beyondTotal?: number }>;
  /** The most recent messages of one thread, oldest first. */
  readThread(client: SurfaceClient, channelId: string, threadKey: string, options?: { limit?: number; botUserId?: string; requireNativeThread?: boolean }): Promise<ThreadMessage[]>;
  /** Markdown as one message in this chat system's own markup, its mention and broadcast markup
   *  defanged: the text a person or a model wrote never pings anyone. */
  format(markdown: string): string;
  /** A conversation id as this surface hands it out: "<channel>:<thread>", or null. */
  parseId(id: string): { channelId: string; threadKey: string } | null;
  /** The live progress view of a turn (or a promise of it); null when the surface shows none.
   *  `replyMentions: false` keeps the finished answer from naming its author. */
  progress(view: unknown, client: SurfaceClient, channelId: string, threadKey: string, options: Record<string, unknown>): any;
  /** Optional: the thread's native "working" status line (`status` "" clears it); false when it
   *  was not shown. Without it a waiting thread shows nothing more. */
  assistantStatus?(client: SurfaceClient, channelId: string, threadKey: string, status: string, loadingMessages?: string[], options?: { username?: string }): Promise<boolean> | boolean;
  /** Post a finished turn's answer in the thread. */
  deliver(client: SurfaceClient, args: { channel: string; threadKey: string; result: unknown; footer?: boolean }): Promise<unknown>;
  directory(client: SurfaceClient): Promise<unknown>;
  /** Record a request posted on a person's behalf as that person's own message in the thread. */
  recordRequest(client: SurfaceClient, args: { channelId: string; threadKey: string; messageId: string; userId: string; slug?: string; text?: string; assertCurrent?: () => void }): Promise<boolean>;
  /** Remember who started a thread whose first message (`posted`) the gateway posted for them.
   *  Returns the thread's key when it is not the posted message's id. */
  indexOpenedThread(client: SurfaceClient, args: { channelId: string; slug: string; threadKey: string; creatorId: string; botUserId?: string; title: string; posted?: PostedMessage }): Promise<string | void>;
  /** Mark a thread Done for its starter, with every access check re-run. */
  markDone(client: SurfaceClient, args: { channelId: string; threadKey: string; userId: string; assertCurrent?: () => void }): Promise<DoneResult>;
  /** A link a person can open to reach the thread; "" when the surface has none. */
  link(client: SurfaceClient, channelId: string, threadKey: string): Promise<string>;
  /** Optional: a link a person can open to reach the conversation itself, not one of its threads;
   *  "" when it cannot be derived. Where the chat system declares `conversationLinks:
   *  "app-and-web"` the link opens its app and `browser` asks for its web client instead;
   *  `workspaceId` names the workspace when the caller holds it (else the live connection's).
   *  The caller has already checked that the person may open the conversation. */
  channelLink?(client: SurfaceClient, channelId: string, options?: { browser?: boolean; workspaceId?: string }): Promise<string>;
  /** Optional: a web link to one thread built from its ids alone, with no call to the chat
   *  system — for lists of many threads (the Automations board's runs). "" when it cannot be
   *  derived. The caller has already checked that the person may see the thread. */
  threadLink?(channelId: string, threadKey: string, options?: { workspaceId?: string }): string;
  /** Optional: a string that changes whenever this account's Activity list on this chat system
   *  would, read from local state only (the live page polls it). Without it the page refreshes
   *  this chat system's rows from the gateway's own thread index and thread-change events. */
  refreshKey?(userId: string): string;
  /** Optional: one bounded pass over older history this chat system holds beyond the index,
   *  indexing what this account may see; `beforeWrite` re-checks the caller before each write.
   *  Without it there is no history beyond the index to find (the gateway's own index holds it). */
  discoverHistory?(client: SurfaceClient, userId: string, options?: { beforeWrite?: () => Promise<void> }): Promise<{ scanned: number; moreHistory: boolean; incomplete: boolean; [fact: string]: unknown }>;
  /** Optional: a new cached reader of this chat system's thread evidence for one Activity router
   *  (`permalink` a thread message's link, `inspect` its completion). Without it a route that needs
   *  one has no link to give. */
  threadReader?(): ActivityThreadReader;
  /** Optional: is a turn, job or pending question running in this thread right now? Without it the
   *  gateway's own thread index answers. */
  isLive?(channelId: string, threadKey: string): boolean;
  /** Optional: write one Activity mark (`state`, set or cleared by `value`) for `userId`, the
   *  account of this chat system the caller's checks admitted. The caller has re-run every access
   *  check first (src/web/activity.js); this is the write alone, plus what the chat system keeps
   *  beside it (Slack's follow-up done marker). False when nothing was written. Without it the
   *  Activity page refuses every mark on this chat system's threads. Done for a person working
   *  from elsewhere (voice, a direct message) stays `markDone`, which runs its own checks. */
  setThreadState?(userId: string, channelId: string, threadKey: string, state: ThreadState, value: boolean): boolean;
  /** Optional: who started the thread, read from the chat system itself rather than the index
   *  ("" when it cannot tell). A chat system whose index is kept per account confirms the starter
   *  here before a Done or Later mark; without it such a mark is refused. */
  threadStarter?(client: SurfaceClient, channelId: string, threadKey: string): Promise<string>;
  /** Optional: bring what the chat system shows in the thread in line with a Done or Later mark
   *  just written (Slack's root reactions). Decoration only: the caller does not wait for it. */
  afterDone?(client: SurfaceClient, channelId: string, threadKey: string): Promise<void>;
  /** Optional: mark every open thread this account started done, each with its access re-checked,
   *  for a chat system whose threads are indexed per account. Without it there is nothing of this
   *  chat system's for a bulk Done pass to mark here (the gateway's own index is marked row by row). */
  markAllDone?(client: SurfaceClient, userId: string, options: BulkDoneOptions): Promise<BulkDoneResult>;
  /** Optional: how many threads `markAllDone` would consider now, for the confirmation's number. */
  openOwnedCount?(userId: string, options: Omit<BulkDoneOptions, "beforeWrite">): number;
  /** Optional: the name and picture a request posted for this person is shown under, or null
   *  when the chat system cannot post under a person's name (then the plain line names them). */
  persona?(client: SurfaceClient, userId: string, name: string): Promise<{ username: string; iconUrl?: string } | null>;
  /** Which sending account this live connection is ("" when it cannot tell): a saved answer is
   *  delivered only by the account it was saved for. */
  deliveryIdentity(connection: SurfaceConnection | null): string;
  /** Post a saved answer (gateway/turn-answer.ts) after a restart, as its turn would have:
   *  `text` is the answer, already labeled when an earlier copy may be visible. */
  deliverSaved(client: SurfaceClient, saved: SavedAnswer, text: string): Promise<void>;
  /** The saved-answer record for a turn's final reply (see gateway/turn-answer.ts). */
  answer(args: { access: "voice" | "delegated"; client?: SurfaceClient; channelId: string; threadKey: string; authorId: string; slug: string; isDM: boolean; workspaceId?: string; botUserId?: string; preview?: boolean; placeholder?: unknown; text: string; footer?: string }): any;
}

const REQUIRED = ["connection", "access", "snapshot", "readThread", "format", "parseId", "progress", "deliver", "directory", "recordRequest", "indexOpenedThread", "markDone", "link", "answer", "deliveryIdentity", "deliverSaved"] as const;
const surfaces = new Map<string, ConversationSurface>();

// The chat systems this build ships are registered on first use, not while this file loads: the
// chat systems' own modules reach back to the core, and whichever file of that cycle loads first
// must not find another one half-initialized.
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  registerConversationSurface("slack", slackConversationSurface);
  registerConversationSurface("googlechat", createThreadConversationSurface({ platform: "googlechat", workspaceContext: googleChatWorkspaceContext }));
  registerConversationSurface("msteams", createThreadConversationSurface({ platform: "msteams", workspaceContext: teamsWorkspaceContext }));
}

export function registerConversationSurface(platform: string, surface: ConversationSurface) {
  wire();
  for (const name of REQUIRED) if (typeof surface?.[name] !== "function") throw new Error(`conversation surface ${platform} is missing ${name}()`);
  surfaces.set(platform, Object.freeze({ ...surface }));
}

export function hasConversationSurface(platform: string) { wire(); return surfaces.has(platform); }
/** Every chat system with a surface, in registration order. */
export function conversationPlatforms() { wire(); return [...surfaces.keys()]; }

export function conversationSurface(platform: string): ConversationSurface {
  wire();
  const surface = surfaces.get(platform);
  if (!surface) throw Object.assign(new Error(`Working with conversations from elsewhere is not available on ${platform} yet.`), { status: 501, code: "surface_unavailable" });
  return surface;
}

/**
 * A web link that opens a conversation (not one of its threads) on its own chat system, for a card
 * button: the surface's `channelLink`, its web client where the chat system has an app and a web
 * client. "" when the chat system has no surface or no link can be derived. The caller has already
 * checked that the people who see the link may open the conversation (the chat system still
 * enforces its own access on open).
 */
export async function conversationWebLink(conversationId: string): Promise<string> {
  try {
    const surface = conversationSurface(platformOfConversation(conversationId));
    const url = String(await surface.channelLink?.(null, conversationId, { browser: true }) || "");
    return /^https?:\/\//i.test(url) ? url : "";
  } catch {
    return "";
  }
}
