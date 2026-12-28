// The conversation surface of a chat system whose threads the gateway indexes itself: Google Chat
// and Microsoft Teams today. The list is src/gateway/platform-threads.js, the transport is the
// chat system's live connector, and the answer is delivered the way that system's own turns are
// (a working message that becomes the answer). One implementation serves every such system: what
// differs between them comes from the connector and the platform adapter, and the one check that
// needs the system's own roster (is this account a member right now?) is handed in by the wiring
// file, so nothing here imports a chat system.
//
// A conversation is addressed by its SESSION key, the key its turns and its Activity row use: a
// native thread, the conversation itself (a direct message's main flow), or a group chat's
// "group:<message>" session. The native reply address is derived from it by the connector.
import { getChannelEntry, getChannelMeta, getUser } from "../config/store.js";
import {
  getPlatformThread, isPlatformThreadParticipant, listPlatformThreadsForUser, platformThreadIsLive, platformThreadsInChannel, platformThreadUrl,
  platformThreadUrlsInChannel, recordPlatformThreadOutcome, recordPlatformThreadRequest, setPlatformThreadDone, setPlatformThreadHidden, setPlatformThreadLater,
} from "../gateway/platform-threads.js";
import { footerText } from "../gateway/reply-stats.js";
import { getThreadSudo, sudoThreadKeys } from "../gateway/thread-engine.js";
import { personIdentities } from "../gateway/person-identities.ts";
import { boundedChannelThreads, countBeyond, emptyIndexCut, indexCutResult, threadIndexBound } from "../gateway/conversation-counts.ts";
import { deliverConversationAnswer } from "./answer-delivery.js";
import { createConversationProgress } from "./conversation-progress.js";
import type { ActivityAccess, ActivityPerson, ConversationRow, ConversationSurface, PersonAccess, SurfaceConnection, ThreadState } from "./conversation-surface.ts";
import type { SavedAnswer } from "../gateway/turn-answer.ts";
import { parseConversationId, platformOfConversation } from "./ids.js";
import { liveConnector } from "./live.js";
import { formatOutboundFor, platformLabel, platformOr } from "./registry.js";
import { rememberReplySession } from "./reply-sessions.js";
import { rememberOwnMessage } from "./own-messages-delete.ts";
import { sharedFileNames } from "./format/shared-files.ts";
import type { TurnEvent } from "../engines/events.ts";

/** The chat system's own "is this account a member of this conversation right now" check. Throws when it is not. */
export type WorkspaceCheck = (grant: { channelId: string; ownerId: string; slug: string }, options: { connector: unknown }) => Promise<{ userIsAdmin?: boolean }>;

type Connector = {
  platform?: string; workingText?: string; deliveryIdentity?: string; ready?: () => boolean;
  post: (message: Record<string, unknown>) => Promise<{ messageId?: string; threadKey?: string; conversationId?: string } | null>;
  edit?: (message: Record<string, unknown>) => Promise<unknown>;
  readHistory?: (args: { conversationId: string; threadKey?: string; limit?: number }) => Promise<Array<{ id?: string; name?: string; createTime?: string; sender?: string; fromApp?: boolean; ownApp?: boolean; text?: string; attachments?: Array<{ name?: string }> }>>;
  threadFor?: (key: string) => string | null;
  supportsThreads?: (conversationId: string) => boolean;
};

const MESSAGE_CHARS = 600;
const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const refuse = (status: number, message: string, code = "") => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
// The code a chat system's access check puts on a decided refusal (see its workspace-access.js).
const ACCESS_REFUSED = "access_refused";
const isDirect = (entry: any) => Boolean(entry?.isDM || entry?.type === "im");
const failed = (result: any) => Boolean(result?.engineError || result?.isError || result?.error);

export function createThreadConversationSurface({ platform, workspaceContext, connector: connectorOf = () => liveConnector(platform) as Connector | null }:
  { platform: string; workspaceContext: WorkspaceCheck; connector?: () => Connector | null }): ConversationSurface {
  const label = platformLabel(platform);
  const live = () => { const connector = connectorOf(); return connector && connector.ready?.() !== false ? connector : null; };
  // The client an operation was given is this system's connector; anything else (a call's own
  // chat client, nothing at all after a restart) resolves to the live one.
  const using = (client: unknown) => ((client as Connector)?.platform === platform && typeof (client as Connector)?.post === "function" ? client as Connector : live());
  const required = (client: unknown) => {
    const connector = using(client);
    if (!connector) throw refuse(503, `${label} is not connected right now. Try again in a moment.`, "surface_offline");
    return connector;
  };
  const native = (connector: Connector, threadKey: string) => connector.threadFor?.(threadKey) || "";
  const DENIED = () => refuse(403, "Only the conversation's starter with current access can mark it Done.");

  /** The Activity page's rule for ONE account of this chat system. */
  async function access(_client: unknown, userId: string): Promise<PersonAccess> {
    const user = (await getUser(userId).catch(() => null)) || {};
    const metas = new Map<string, Promise<any>>(), rosters = new Map<string, Promise<{ userIsAdmin?: boolean } | null>>();
    let unavailable = false;
    // One roster read per conversation per pass: a list checks many threads of the same space.
    const member = (entry: any) => {
      if (!rosters.has(entry.channelId)) rosters.set(entry.channelId, (async () => {
        const connector = live();
        if (!connector) { unavailable = true; return null; }
        // Both a refusal and a roster that could not be read fail closed here. Only the refusal is
        // an answer: a failed read is reported as `unavailable`, so a caller that would otherwise
        // discard a waiting request or a saved answer waits instead.
        try { return await workspaceContext({ channelId: entry.channelId, ownerId: userId, slug: entry.slug }, { connector }); }
        catch (error) { if ((error as { code?: unknown })?.code !== ACCESS_REFUSED) unavailable = true; return null; }
      })());
      return rosters.get(entry.channelId)!;
    };
    const allows = async (entry: any, threadKey = ""): Promise<boolean> => {
        if (!entry?.slug || platformOfConversation(entry.channelId) !== platform || entry.disabled || entry.archived || entry.deleted) return false;
        if (!metas.has(entry.slug)) metas.set(entry.slug, getChannelMeta(entry.slug));
        const meta = await metas.get(entry.slug);
        if (!meta || meta.disabled || meta.archived || meta.deleted || (meta.botMembership && meta.botMembership !== "member")) return false;
        // A thread is the account's own only once that account wrote in it.
        if (threadKey && !isPlatformThreadParticipant(entry.channelId, threadKey, userId)) return false;
        const context = await member(entry);
        if (!context) return false;
        if (threadKey && !context.userIsAdmin && await getThreadSudo(entry.slug, threadKey)) return false;
        return true;
    };
    return {
      user,
      get unavailable() { return unavailable; },
      allows,
      // `allows` reads the conversation's roster for every kind of conversation here.
      membersOnly: true,
    };
  }

  /** The Activity page's rule for a PERSON: any of their accounts on this chat system (linked by an
   *  administrator, read from either side) that took part in the thread, when one is given, and is
   *  a member of the conversation right now. Only the explicit link grants nothing more: each
   *  account keeps its own admission, roster and `/sudo` rule, and the link is read again after
   *  the roster request, which it can be revoked during. */
  async function activityAccess({ ownerId, accountId = "" }: ActivityPerson, channelId: string, threadKey = ""): Promise<ActivityAccess> {
    const refused: ActivityAccess = { allowed: false };
    if (platformOfConversation(channelId) !== platform) return refused;
    const entry = await getChannelEntry(channelId);
    if (!entry || entry.disabled || entry.archived || entry.deleted) return refused;
    const meta = await getChannelMeta(entry.slug);
    if (!meta || meta.disabled || meta.archived || meta.deleted || meta.botMembership && meta.botMembership !== "member") return refused;
    for (const { userId, platform: accountOn } of await personIdentities(ownerId)) {
      // Only an account of this conversation's own chat system can be a member of it.
      if (accountOn !== platform || (accountId && userId !== accountId)) continue;
      if (threadKey && !isPlatformThreadParticipant(channelId, threadKey, userId)) continue;
      try {
        const context = await workspaceContext({ channelId, ownerId: userId, slug: entry.slug }, { connector: connectorOf() });
        if (threadKey && !context.userIsAdmin && await getThreadSudo(entry.slug, threadKey)) continue;
        // Linking can be revoked while the native roster request is in flight.
        if (!(await personIdentities(ownerId)).some((identity) => identity.userId === userId)) continue;
        return { ...context, allowed: true, userId, platform };
      } catch { /* Missing membership and disconnected transports fail closed. */ }
    }
    return refused;
  }

  async function snapshot(_client: unknown, userId: string, requested: { filter?: string; search?: string; pageSize?: number; bound?: number; thread?: string } = {}) {
    const filter = String(requested.filter || "all"), needle = String(requested.search || "").trim().toLowerCase();
    // At most `size` threads are listed; a matching thread past them is counted (`beyond`), so the
    // list's total is the real number (src/gateway/conversation-counts.ts).
    const bound = threadIndexBound(requested.bound);
    const size = Math.min(Math.max(Number(requested.pageSize) || bound, 1), bound);
    const only = typeof requested.thread === "string" ? requested.thread : "";
    const ctx = await access(null, userId);
    if (!ctx.user.approved && !ctx.user.isAdmin) return { rows: [] };
    const entries = new Map<string, any>();
    // Past the bound a thread is counted only in a conversation the account may open right now
    // (the conversation-level check, once per conversation).
    const conversationAllowed = new Map<string, boolean>();
    const rows: ConversationRow[] = [];
    const cut = emptyIndexCut();
    for (const row of listPlatformThreadsForUser(userId) as any[]) {
      if (row.platform !== platform || row.hidden_ms > 0) continue;
      if (only && `${row.channel_id}:${row.thread_ts}` !== only) continue;
      if (!(filter === "all-statuses" || (filter === "all" ? row.status !== "done" : row.status === filter))) continue;
      if (!entries.has(row.channel_id)) entries.set(row.channel_id, await getChannelEntry(row.channel_id));
      const entry = entries.get(row.channel_id);
      if (!entry || entry.slug !== row.slug) continue;
      const channelName = String(entry.name || "Conversation");
      // The search reads every thread of the index before the bound applies.
      if (needle && !`${row.title} ${channelName}`.toLowerCase().includes(needle)) continue;
      if (rows.length >= size) {
        if (!conversationAllowed.has(row.channel_id)) conversationAllowed.set(row.channel_id, Boolean(await ctx.allows({ ...entry, channelId: row.channel_id }, "")));
        if (conversationAllowed.get(row.channel_id)) {
          countBeyond(cut, { channel_id: row.channel_id, channelName, isDM: isDirect(entry) }, { status: row.status, dismissed: row.dismissed_ms > 0 });
        }
        continue;
      }
      if (!await ctx.allows({ ...entry, channelId: row.channel_id }, row.thread_ts)) continue;
      rows.push({ channel_id: row.channel_id, thread_ts: row.thread_ts, title: row.title, channelName, status: row.status,
        last_message_ms: row.last_message_ms, isDM: isDirect(entry) });
    }
    const left = indexCutResult(cut);
    return { rows, total: rows.length + left.beyondTotal, unavailable: Boolean(ctx.unavailable), ...left };
  }

  // Every agent thread in ONE conversation the account may see: it is a member of the
  // conversation right now (the roster check), and a `/sudo` thread stays hidden from a non-admin.
  // Writing in a thread is not required here, unlike the account's own Activity list. It lists at
  // most the bound and counts every match past it (src/gateway/conversation-counts.ts
  // `boundedChannelThreads`): one index query and one sudo query, whatever the conversation's size.
  async function channelThreads(_client: unknown, userId: string, channelId: string, requested: { filter?: string; search?: string; pageSize?: number; bound?: number; threadKey?: string } = {}) {
    const ctx = await access(null, userId);
    const entry = await getChannelEntry(channelId);
    if (!entry || (!ctx.user.approved && !ctx.user.isAdmin) || !await ctx.allows({ ...entry, channelId }, "")) return { rows: [], unavailable: Boolean(ctx.unavailable) };
    const sudo = ctx.user.isAdmin ? new Set<string>() : sudoThreadKeys(entry.slug);
    const threadKey = typeof requested.threadKey === "string" ? requested.threadKey : "";
    const read = boundedChannelThreads(platformThreadsInChannel(channelId, { threadKey }) as any[],
      { channel_id: channelId, channelName: String(entry.name || "Conversation"), isDM: isDirect(entry) },
      { ...requested, threadKey }, { belongs: (row) => row.slug === entry.slug && row.platform === platform, hidden: (row) => sudo.has(row.thread_ts) });
    return { ...read, unavailable: Boolean(ctx.unavailable) };
  }

  async function readThread(client: unknown, channelId: string, threadKey: string, { limit = 40, requireNativeThread = false }: { limit?: number; requireNativeThread?: boolean } = {}) {
    const connector = required(client);
    if (typeof connector.readHistory !== "function") throw refuse(501, `Reading earlier messages is not available on ${label}.`);
    // A reader's own refusal (a missing permission, a conversation it cannot read) is the answer.
    const thread = native(connector, threadKey);
    if (requireNativeThread && !thread) throw refuse(403, "The job has no readable native thread.");
    const rows = await connector.readHistory({ conversationId: channelId, threadKey: thread, limit: Math.min(Math.max(limit, 1), 100) })
      .catch((error: any) => { throw refuse(Number(error?.status) || 502, clean(error?.message || `${label} could not read that conversation.`, 400)); });
    return rows.slice(-limit).map((row) => {
      const sender = clean(row.sender, 80) || "Member";
      // The reader's own message id (what a post returns as `messageId`) and its time.
      const id = String(row.id || row.name || ""), at = Date.parse(String(row.createTime || ""));
      // Its files by name only, as the reader gives them (./format/shared-files.ts).
      const files = sharedFileNames(row.attachments);
      // "agent" is this gateway's own app only. Another app's message keeps its reader's name (the
      // "[app]" label); when the reader cannot tell its own app (`ownApp` absent), an app's message
      // stays the agent's, so the agent's replies are never relabelled as someone else's.
      const agent = row.fromApp === true && row.ownApp !== false;
      return { ts: String(row.createTime || ""), from: agent ? "agent" : sender, name: sender, text: clean(row.text, MESSAGE_CHARS),
        ...(id ? { id } : {}), ...(Number.isFinite(at) ? { at } : {}), ...(files.length ? { files } : {}) };
    }).filter((row) => row.text || row.files?.length);
  }

  /** Markdown as ONE message of this chat system; what does not fit its message size is cut. */
  function format(markdown: string) {
    const chunks = formatOutboundFor(platform, String(markdown ?? ""), { directory: null }).chunks || [];
    if (!chunks.length) return "";
    // The formatter splits between lines only, so one very long line is cut here.
    const max = Number(platformOr(platform).capabilities?.maxMessageChars) || 4_000;
    const first = String(chunks[0].text);
    return chunks.length > 1 || first.length > max ? `${first.slice(0, max - 1)}…` : first;
  }

  // "<conversation>:<session key>". Both halves may contain colons, so the split is the one whose
  // halves name a thread this gateway indexed.
  function parseId(id: string) {
    const text = String(id || "");
    // The chat system's own id prefix ("teams:", "gchat:"): a fact of its adapter, not its name.
    const prefix = String(platformOr(platform).idPrefix || "");
    if (!prefix || !text.startsWith(prefix)) return null;
    for (let at = text.indexOf(":", prefix.length); at > 0; at = text.indexOf(":", at + 1)) {
      const channelId = text.slice(0, at), threadKey = text.slice(at + 1);
      if (threadKey && getPlatformThread(channelId, threadKey)) return { channelId, threadKey };
    }
    return null;
  }

  // A reply the gateway posts in a session that is not a native thread (a group chat) is how a
  // person quotes their way back into it.
  // Every such message is also the gateway's own in that session: what `/delete` may remove.
  const remembers = (channelId: string, threadKey: string, isDM: boolean) => (sent: { messageId?: string } | null | undefined) => {
    if (sent?.messageId) try { rememberOwnMessage(channelId, sent.messageId, threadKey); } catch { /* the answer is already posted */ }
    if (!isDM && sent?.messageId) try { rememberReplySession(channelId, sent.messageId, threadKey); } catch { /* the answer is already posted */ }
  };

  /** The live view of one turn: a working message in the thread that becomes the answer. */
  async function progress(_view: unknown, client: unknown, channelId: string, threadKey: string, options: Record<string, unknown> = {}) {
    const connector = using(client);
    if (!connector) return null;
    const isDM = Boolean(options.isDM), thread = native(connector, threadKey);
    // The answer names its author only where the caller allows it (`replyMentions`); an author who
    // is attribution only (an API run's caller-named author) is never tagged.
    const message = { conversationId: channelId, rawConversationId: parseConversationId(channelId).id, threadKey: thread, isDM,
      userId: options.replyMentions === false ? "" : String(options.authorId || ""), userName: String(options.authorName || "") };
    const remember = remembers(channelId, threadKey, isDM);
    const sent = await connector.post({ conversationId: channelId, threadKey: thread, text: connector.workingText || "_Working on it…_" }).catch(() => null);
    const placeholder = sent?.messageId ? { ...sent, messageId: sent.messageId } : null;
    remember(placeholder);
    const view = createConversationProgress({ connector, message, placeholder, adapter: platformOr(platform) });
    let prefix = "", stopped = false;
    const halt = async () => { if (stopped) return false; stopped = true; await view.stop(); return true; };
    return {
      ownsFinal: true, placeholder,
      onDelta: () => view.activity(),
      onEvent: (event: TurnEvent) => {
        if (event?.kind === "answer_note" && event.scope === "gateway") { prefix = String(event.text || ""); return; }
        view.event(event);
      },
      onRuntimeResolved: (runtime: any) => view.runtime(runtime),
      // A working message must never outlive its turn looking alive.
      async stop() {
        if (await halt() && placeholder?.messageId) {
          await connector.edit?.({ conversationId: channelId, messageId: placeholder.messageId, text: "_⏹ This turn ended without an answer._" }).catch(() => {});
        }
      },
      async finalize(result: any) {
        await halt();
        await deliverConversationAnswer(connector, message, placeholder, `${prefix}${String(result?.content || "").trim() || "_(no output)_"}`, remember, footerText(result));
        try { recordPlatformThreadOutcome(channelId, threadKey, { status: failed(result) ? "error" : "idle" }); } catch { /* Activity cannot replace the answer */ }
      },
    };
  }

  async function deliver(client: unknown, { channel, threadKey, result, footer = false }: { channel: string; threadKey: string; result: any; footer?: boolean }) {
    const connector = required(client);
    const isDM = isDirect(await getChannelEntry(channel));
    const message = { conversationId: channel, rawConversationId: parseConversationId(channel).id, threadKey: native(connector, threadKey), isDM, userId: "", userName: "" };
    await deliverConversationAnswer(connector, message, null, String(result?.content || "").trim() || "_(no output)_", remembers(channel, threadKey, isDM), footer ? footerText(result) : "");
    try { recordPlatformThreadOutcome(channel, threadKey, { status: failed(result) ? "error" : "idle" }); } catch { /* best-effort */ }
  }

  // A saved answer after a restart: edited into the turn's own working message where it still
  // exists, with the turn's footer and menu.
  async function deliverSaved(client: unknown, saved: SavedAnswer, text: string) {
    const connector = required(client);
    const message = { rawConversationId: saved.rawChannelId, threadKey: saved.threadKey, userId: saved.authorId, isDM: saved.isDM };
    await deliverConversationAnswer(connector, message, saved.placeholder || null, text, remembers(saved.channelId, saved.sessionKey, saved.isDM), saved.footer, saved.menu || null);
  }

  async function recordRequest(_client: unknown, { channelId, threadKey, messageId, userId, slug = "", text = "", assertCurrent }:
    { channelId: string; threadKey: string; messageId: string; userId: string; slug?: string; text?: string; assertCurrent?: () => void }) {
    // A thread the gateway opened for the person was indexed when it was opened.
    if (!messageId || messageId === threadKey) return true;
    const entry = await getChannelEntry(channelId);
    if (!entry || (slug && entry.slug !== slug)) throw new Error("You no longer have access to this conversation.");
    assertCurrent?.();
    if (!isDirect(entry)) rememberReplySession(channelId, messageId, threadKey);
    return Boolean(recordPlatformThreadRequest({ channelId, slug: entry.slug, threadKey, messageId, userId, title: text }));
  }

  // The session key of a thread whose first message the gateway just posted: its native thread
  // where the conversation has threads, otherwise a group session a quoted reply continues.
  async function indexOpenedThread(client: unknown, { channelId, slug, creatorId, title, posted }:
    { channelId: string; slug: string; threadKey: string; creatorId: string; botUserId?: string; title: string; posted?: { messageId?: string; threadKey?: string } | null }) {
    const connector = required(client);
    const messageId = String(posted?.messageId || "");
    if (!messageId) throw refuse(502, "Could not post the request in the channel.");
    const thread = native(connector, String(posted?.threadKey || "")) || (connector.supportsThreads?.(channelId) ? native(connector, messageId) : "");
    const key = thread || `group:${messageId}`;
    rememberReplySession(channelId, messageId, key);
    recordPlatformThreadRequest({ channelId, slug, threadKey: key, messageId, userId: creatorId, title, opened: true, threaded: Boolean(thread) });
    return key;
  }

  async function markDone(client: unknown, { channelId, threadKey, userId, assertCurrent }: { channelId: string; threadKey: string; userId: string; assertCurrent?: () => void }) {
    const entry = await getChannelEntry(channelId);
    const ctx = await access(client, userId);
    const row = getPlatformThread(channelId, threadKey) as any;
    if (!entry || !(ctx.user.approved || ctx.user.isAdmin) || !await ctx.allows({ ...entry, channelId }, threadKey) || !row) {
      throw refuse(403, "Could not find this thread among the conversations you can access.");
    }
    if (row.starter_id !== userId) throw DENIED();
    // This callback is synchronous: after it, no awaited work separates authorization from the write.
    assertCurrent?.();
    const alreadyDone = row.done_ms > 0;
    if (!alreadyDone && platformThreadIsLive(channelId, threadKey)) throw refuse(409, "That conversation is still running. Mark it done after it stops.", "thread_running");
    if (!alreadyDone && !setPlatformThreadDone(channelId, threadKey, userId, true)) throw DENIED();
    return { done: true, alreadyDone, title: String(row.title || "") };
  }

  // One Activity mark in the gateway's own index, for the account the Activity page's checks
  // admitted (they ran first). The index keeps the mark; the chat system shows none of it.
  function setThreadState(userId: string, channelId: string, threadKey: string, state: ThreadState, value: boolean) {
    const write = state === "hidden" ? setPlatformThreadHidden : state === "later" ? setPlatformThreadLater : setPlatformThreadDone;
    return Boolean(write(channelId, threadKey, userId, value));
  }

  // The conversation itself, as this chat system's adapter builds the link from the
  // conversation's id, name and indexed thread links (`conversationLink`); "" when it cannot.
  // These links are web links: the browser alternative is the same link.
  async function channelLink(_client: unknown, channelId: string, _options: { browser?: boolean; workspaceId?: string } = {}) {
    const build = (platformOr(platform) as { conversationLink?: (facts: { conversationId: string; name: string; threadUrls: string[] }) => unknown }).conversationLink;
    if (typeof build !== "function" || platformOfConversation(channelId) !== platform) return "";
    const entry = await getChannelEntry(channelId);
    if (!entry) return "";
    try {
      const link = new URL(String(build({ conversationId: parseConversationId(channelId).id, name: String(entry.name || ""), threadUrls: platformThreadUrlsInChannel(channelId) }) || ""));
      return link.protocol === "https:" && !link.username && !link.password && !link.port ? link.href : "";
    } catch { return ""; }
  }

  return {
    connection() { const connector = live(); return connector ? { client: connector } : null; },
    channelLink,
    // The gateway's own index holds every thread, so there is no older history to discover and
    // no evidence to cache; whether a thread is running is that index's answer.
    isLive: (channelId: string, threadKey: string) => platformThreadIsLive(channelId, threadKey),
    access, activityAccess, snapshot, channelThreads, readThread, format, parseId, progress, deliver, recordRequest, indexOpenedThread, markDone, setThreadState,
    directory: async () => null,
    deliveryIdentity: (connection: SurfaceConnection | null) => String((connection?.client as Connector | undefined)?.deliveryIdentity || ""),
    deliverSaved,
    link: async (_client: unknown, channelId: string, threadKey: string) => platformThreadUrl(getPlatformThread(channelId, threadKey)),
    answer: ({ client, access: answerAccess, channelId, threadKey, authorId, slug, isDM, preview, placeholder, text, footer }) => {
      const connector = using(client);
      return { platform, channelId, rawChannelId: parseConversationId(channelId).id, threadKey: connector ? native(connector, threadKey) : "", sessionKey: threadKey,
        authorId, slug, isDM, text, footer: footer || "", menu: null, placeholder: placeholder || null, identity: connector?.deliveryIdentity || "",
        access: answerAccess, ...(preview ? { preview: true } : {}) };
    },
  };
}
