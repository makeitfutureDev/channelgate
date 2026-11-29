// One person's own conversations, worked from somewhere else.
//
// A voice call, the agent in a person's direct message and the Activity page all need the same
// five things for ONE person: list their conversations, search them, read one, send a request
// into one, and mark one Done. This module is the only implementation of those five. It knows no
// chat system: what differs per system (the access rule's inputs, reading a thread, the message
// markup, the progress card, the final delivery) comes from the surface that chat system
// registered in src/platforms/conversation-surface.ts.
//
// Nothing here widens access. Every operation is admitted by the Activity page's own rule for
// that person, asked again at each step that matters: when a conversation is opened, when a
// request leaves the queue, and before an answer saved across a restart is delivered.
//
// A request is posted visibly in the target thread under the person's name before anything runs,
// and its turn is authored by that person — exactly what a typed message there would be, in that
// channel's own container, mode, secrets and queue.
import { getProgressView } from "../config/settings.js";
import { getChannelEntry, getUser, listChannels } from "../config/store.js";
import { userReplyMentionsEnabled } from "../config/user-preferences.js";
import { postNotice } from "../platforms/notify.js";
import { conversationSurface, type ConversationRow } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { finishActiveRun } from "./active-runs.js";
import { beginDelegatedExecution, reserveDelegatedTurn, type DelegatedRequest } from "./delegated-turn.ts";
import { footerText } from "./reply-stats.js";
import { runMessage } from "./run.js";
import { isForceStopping } from "./shutdown.js";
import { runQueue } from "./thread-turn-owner.ts";
import { deliverTurnAnswer } from "./turn-answer.ts";
import { turnReplyCallbacks } from "./turn-replies.ts";
import { recordUsage } from "./usage.js";

export const INITIAL_CONVERSATIONS = 8;
export const MAX_LISTED_CONVERSATIONS = 20;
export const MAX_REQUEST_CHARS = 4_000;
export const MAX_READ_MESSAGES = 40;
export const CONVERSATION_STATUS_FILTERS = Object.freeze(["open", "working", "waiting", "error", "idle", "later", "done", "all"]);

/** The person an operation is for, with the chat-system client that acts for the gateway. */
export type Person = { client: unknown; userId: string; name?: string; workspaceId?: string; botUserId?: string };
export type ListedConversation = { id: string; title: string; channel: string; status: string; lastActivity: string };
export type NamedMessage = { from: string; text: string };

/** How an intermediary's request is worded where people read it. */
export type RequestWords = {
  /** The line prefix in the thread, e.g. "🎙️" and "voice call". */
  icon: string; via: string;
  /** "spoken request", "voice-call task", "voice request", "caller", "call". */
  request: string; task: string; queued: string; who: string; intermediary: string;
};

export type ConversationRequest = {
  runId: string; origin: string; channelId: string; slug: string; isDM: boolean; threadKey: string;
  /** What the thread shows. */
  shown: string;
  /** What the engine receives; a function is evaluated when the request leaves the queue. */
  text: string | (() => string);
  /** True when the visible request is already the thread's first message. */
  posted?: boolean;
  overrides?: Record<string, unknown> | null;
  taskKind: string; answerAccess: "voice" | "delegated"; words: RequestWords;
};

export type RequestHooks = {
  /** Throws when the intermediary is gone; called synchronously right before a write. */
  assertLive?: () => void;
  /** True once the intermediary ended (a call that hung up). */
  gone?: () => boolean;
  /** True when a shutdown must leave this request for recovery. */
  preserved?: () => boolean;
  onRunning?: () => void;
  onEvent?: (event: { kind: string; [field: string]: unknown }) => void;
  /** The engine finished or failed; the answer has not been delivered yet. */
  onSettled?: () => void;
};

export type RequestOutcome = { preserved: true } | { preserved?: false; result: any; failure: string };

type Reservation = { handle: any; acquired: Promise<unknown> };
type Surface = ReturnType<typeof conversationSurface>;
type Posted = { messageId?: string } | null | undefined;
type Deps = {
  runner: (args: Record<string, unknown>) => Promise<any>; queue: typeof runQueue;
  record: (row: Record<string, unknown>) => Promise<unknown>;
  post: (client: unknown, message: { conversationId: string; threadKey?: string; text: string; persona?: Persona | null }) => Promise<Posted>;
  loadEntry: (channelId: string) => Promise<any>; loadUser: (userId: string) => Promise<any>; channels: () => Promise<any[]>; now: () => number;
  // Per-surface operations. Left out, each comes from the surface of the conversation's chat system.
  progress?: Surface["progress"]; deliver?: Surface["deliver"]; directory?: Surface["directory"];
  access?: Surface["access"]; readThread?: Surface["readThread"]; snapshot?: Surface["snapshot"];
  recordRequest?: Surface["recordRequest"]; markDone?: Surface["markDone"]; indexOpenedThread?: Surface["indexOpenedThread"];
  persona?: Surface["persona"];
};

/** How a request posted for a person is shown: their name and picture, or the plain line. */
type Persona = { username: string; iconUrl?: string; userId?: string; fallbackText: string };

const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const bare = (name: unknown) => String(name || "").replace(/^#/, "");
const isDirect = (entry: any) => Boolean(entry?.isDM || entry?.type === "im");

export const channelLabel = (entry: any, channelId: string) => isDirect(entry) ? "your direct messages" : `#${bare(entry?.name || channelId)}`;
export const sameChannel = (needle: unknown, channelId: unknown, name: unknown) => {
  const wanted = bare(String(needle || "").trim()).toLowerCase();
  if (!wanted) return true;
  return String(channelId || "").toLowerCase() === wanted || bare(name).toLowerCase().includes(wanted);
};

export function createConversationService(overrides: Partial<Deps> = {}) {
  const deps: Deps = { runner: runMessage as Deps["runner"], queue: runQueue, record: recordUsage as Deps["record"], post: postNotice as Deps["post"],
    loadEntry: getChannelEntry, loadUser: getUser, channels: listChannels, now: Date.now,
    // An option passed as undefined means "the default", as it does for a function parameter.
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
  const surfaceOf = (channelId: string) => conversationSurface(platformOfConversation(channelId));
  // The person's list is the Activity page's: today that page lists Slack's threads.
  const listSurface = () => conversationSurface("slack");
  const access = (person: Person, channelId: string) => (deps.access || surfaceOf(channelId).access)(person.client, person.userId);

  /** Markdown in the conversation's own message markup. */
  function format(channelId: string, markdown: string) { return surfaceOf(channelId).format(markdown); }

  /** "<channel>:<thread>" as list() hands it out, or null. */
  function parseId(id: string) { return listSurface().parseId(clean(id, 120)); }

  /** The person's own conversations, most recent first — the Activity page's list, never wider. */
  async function list(person: Person, { status = "open", channel = "", query = "", limit = INITIAL_CONVERSATIONS }: { status?: string; channel?: string; query?: string; limit?: unknown } = {}) {
    const filter = CONVERSATION_STATUS_FILTERS.includes(status) ? status : "open";
    const data = await (deps.snapshot || listSurface().snapshot)(person.client, person.userId,
      { filter: filter === "all" ? "all-statuses" : filter === "open" ? "all" : filter, search: clean(query, 200), pageSize: 1000 });
    const rows = ((data?.rows || []) as ConversationRow[]).filter((row) => sameChannel(channel, row.channel_id, row.channelName))
      .sort((a, b) => (b.last_message_ms || 0) - (a.last_message_ms || 0) || Number(b.thread_ts) - Number(a.thread_ts));
    const size = Math.min(Math.max(Number(limit) || INITIAL_CONVERSATIONS, 1), MAX_LISTED_CONVERSATIONS);
    const conversations: ListedConversation[] = rows.slice(0, size).map((row) => ({
      id: `${row.channel_id}:${row.thread_ts}`, title: clean(row.title, 160) || "Untitled conversation",
      channel: row.isDM ? String(row.channelName || "") : `#${bare(row.channelName)}`,
      status: String(row.status || ""), lastActivity: row.last_message_ms ? new Date(row.last_message_ms).toISOString().slice(0, 16).replace("T", " ") : "",
    }));
    return { conversations, total: rows.length, more: rows.length > size, unavailable: Boolean(data?.unavailable) };
  }

  /** True when the person may open this conversation (and thread) right now. */
  async function allowed(person: Person, entry: any, channelId: string, threadKey = "") {
    if (!entry) return false;
    const ctx = await access(person, channelId);
    return Boolean((ctx.user.approved || ctx.user.isAdmin) && await ctx.allows({ ...entry, channelId }, threadKey));
  }

  /** Admit the person to a conversation, or throw 404 (unknown) / 403 (not theirs to open). */
  async function admit(person: Person, channelId: string, threadKey = "", refusal = "You are not authorized to work in that conversation.") {
    const entry = await deps.loadEntry(channelId);
    if (!entry) throw httpError(404, "That conversation is not registered.");
    if (!await allowed(person, entry, channelId, threadKey)) throw httpError(403, refusal);
    return { entry, channelName: channelLabel(entry, channelId), isDM: isDirect(entry) };
  }

  /** A channel by name or id, for opening a new conversation at its top level. */
  async function resolveChannel(wanted: string) {
    const name = clean(wanted, 80);
    if (!name) throw new Error("Give a conversation id or a channel name.");
    const matches = (await deps.channels()).filter((entry: any) => entry && !isDirect(entry) && !entry.archived && !entry.disabled && sameChannel(name, entry.channelId, entry.name));
    const exact = matches.find((entry: any) => bare(entry.name).toLowerCase() === bare(name).toLowerCase() || entry.channelId === name);
    const entry = exact || (matches.length === 1 ? matches[0] : null);
    if (!entry) throw new Error(matches.length ? `Several channels match "${name}": ${matches.slice(0, 5).map((e: any) => `#${bare(e.name)}`).join(", ")}.` : `No channel named "${name}".`);
    return entry;
  }

  /** The most recent messages of an already admitted thread, oldest first, with people named. */
  async function messages(person: Person, channelId: string, threadKey: string, { limit }: { limit?: number } = {}) {
    const rows = await (deps.readThread || surfaceOf(channelId).readThread)(person.client, channelId, threadKey, { ...(limit ? { limit } : {}), botUserId: person.botUserId });
    const names = new Map<string, string>();
    for (const row of rows) if (row.from !== "agent" && !names.has(row.from)) names.set(row.from, clean((await deps.loadUser(row.from).catch(() => null))?.name || "Member", 60));
    const named: NamedMessage[] = rows.map((row) => ({ from: row.from === "agent" ? "Agent" : names.get(row.from) || "Member", text: row.text }));
    return { messages: named, text: named.map((row) => `${row.from}: ${row.text}`).join("\n") };
  }

  /** Admit, then read. */
  async function read(person: Person, channelId: string, threadKey: string, { limit = 15 }: { limit?: number } = {}) {
    const admitted = await admit(person, channelId, threadKey);
    const size = Math.min(Math.max(Number(limit) || 15, 1), MAX_READ_MESSAGES);
    return { conversation: admitted.channelName, ...(await messages(person, channelId, threadKey, { limit: size })) };
  }

  const requestLine = (person: Person, channelId: string, words: RequestWords, shown: string) =>
    `${words.icon} *${person.name || "Someone"} (${words.via}):* ${format(channelId, shown)}`;

  // The request as a message from the person: posted under their own name and picture where the
  // chat system allows it, so the thread reads as a conversation between them and the agent. The
  // icon stays in the text so it is still visible how the request arrived. Where it cannot (or
  // the lookup fails), the plain line that names them is the message.
  async function requestMessage(person: Person, channelId: string, words: RequestWords, shown: string) {
    const fallbackText = requestLine(person, channelId, words, shown);
    const lookup = deps.persona || surfaceOf(channelId).persona;
    let shownAs: { username?: string; iconUrl?: string } | null = null;
    if (typeof lookup === "function") {
      try { shownAs = await lookup(person.client, person.userId, person.name || ""); } catch { shownAs = null; }
    }
    const username = clean(shownAs?.username || "", 80);
    if (!username) return { text: fallbackText };
    const persona: Persona = { username, iconUrl: shownAs?.iconUrl || "", userId: person.userId, fallbackText };
    return { text: `${words.icon} ${format(channelId, shown)}`, persona };
  }

  /** Open a new thread in a channel with the request as its first, visible message. */
  async function openThread(person: Person, { channelId, slug, shown, words }: { channelId: string; slug: string; shown: string; words: RequestWords }) {
    const posted = await deps.post(person.client, { conversationId: channelId, ...(await requestMessage(person, channelId, words, shown)) });
    if (!posted?.messageId) throw httpError(502, "Could not post the request in the channel.");
    await (deps.indexOpenedThread || surfaceOf(channelId).indexOpenedThread)(person.client,
      { channelId, slug, threadKey: posted.messageId, creatorId: person.userId, botUserId: person.botUserId, title: shown });
    return posted.messageId as string;
  }

  /** Accept a request durably and claim its place in the thread's queue. */
  function reserve(person: Person, request: Pick<ConversationRequest, "runId" | "origin" | "channelId" | "slug" | "isDM" | "threadKey" | "shown"> & { reportTo?: DelegatedRequest["reportTo"] }) {
    return reserveDelegatedTurn(deps.queue, { id: request.runId, origin: request.origin, slug: request.slug, channelId: request.channelId,
      threadKey: request.threadKey, authorId: person.userId, isDM: request.isDM, workspaceId: person.workspaceId || "", botUserId: person.botUserId,
      text: request.shown, ...(request.reportTo ? { reportTo: request.reportTo } : {}) });
  }

  /** Release a reservation after run() settled, however it settled. */
  async function release(reservation: { handle: any; key: string }, runId: string, { preserved = false } = {}) {
    const { handle, key } = reservation;
    if (handle.progress?.ownsFinal) await handle.progress.stop().catch(() => {});
    if (!preserved && (!isForceStopping() || handle.aborted)) finishActiveRun(runId);
    deps.queue.release(key, handle);
  }

  /** Post the request under the person's name, wait for the thread, run the turn as that person
   *  and deliver its answer in the thread. Never throws: a failure is the outcome. */
  async function run(person: Person, request: ConversationRequest, { handle, acquired }: Reservation, hooks: RequestHooks = {}): Promise<RequestOutcome> {
    const { client, userId } = person;
    const { channelId, threadKey, words } = request;
    const { controller } = handle;
    const surface = surfaceOf(channelId);
    const preserved = () => hooks.preserved?.() === true || isForceStopping();
    const gone = () => hooks.gone?.() === true;
    let status: any = null, result: any = null, failure = "";
    try {
      const posted = request.posted ? { messageId: threadKey }
        : await deps.post(client, { conversationId: channelId, threadKey, ...(await requestMessage(person, channelId, words, request.shown)) });
      if (!posted?.messageId) throw new Error(`Could not post the ${words.request} in the thread.`);
      await (deps.recordRequest || surface.recordRequest)(client, { channelId, threadKey, messageId: posted.messageId, userId, assertCurrent: hooks.assertLive });
      controller.signal.throwIfAborted();
      await acquired;
      if (preserved()) return { preserved: true };
      if (handle.aborted || gone()) throw Object.assign(new Error(`${words.intermediary} ended before the task started`), { name: "AbortError" });
      hooks.onRunning?.();
      try {
        const dir = await (deps.directory || surface.directory)(client).catch(() => null);
        status = handle.progress = (deps.progress || surface.progress)(getProgressView(), client, channelId, threadKey, {
          isDM: request.isDM, authorId: userId, teamId: person.workspaceId || null, dir, menuOwnerId: userId,
          replyMentions: userReplyMentionsEnabled(await deps.loadUser(userId).catch(() => null)),
        });
      } catch { status = null; }
      try {
        if (!await allowed(person, await deps.loadEntry(channelId), channelId, threadKey)) throw new Error(`The ${words.who} no longer has access to this thread.`);
        controller.signal.throwIfAborted();
        if (preserved()) return { preserved: true };
        if (!beginDelegatedExecution(request.runId)) throw new Error(`The ${words.queued} is no longer queued.`);
        result = await deps.runner({
          channelId, authorId: userId, workspaceId: person.workspaceId || "", threadKey,
          text: typeof request.text === "function" ? request.text() : request.text,
          ...(request.overrides ? { overrides: request.overrides } : {}),
          origin: request.origin, signal: controller.signal, progressReport: Boolean(status),
          ...turnReplyCallbacks(controller.signal, {
            onDelta: status?.onDelta, onRuntimeResolved: status?.onRuntimeResolved,
            onEvent: (event) => { hooks.onEvent?.(event); return status?.onEvent?.(event); },
          }),
        });
      } catch (error: any) {
        failure = handle.aborted || controller.signal.aborted ? "stopped" : (error?.message || String(error));
      }
    } catch (error: any) {
      failure = error?.message || String(error);
    }
    if (preserved() && (!result || result.interrupted) && !handle.aborted) return { preserved: true };
    if (handle.aborted) { result = null; failure = "stopped"; }
    hooks.onSettled?.();
    if (!result) {
      await status?.stop?.().catch(() => {});
      if (!handle.aborted) await deps.post(client, { conversationId: channelId, threadKey, text: `⚠️ The ${words.task} could not run: ${format(channelId, clean(failure, 500))}` }).catch(() => {});
      return { result: null, failure };
    }
    const stopped = () => handle.aborted || (!preserved() && (controller.signal.aborted || gone()));
    const answer = surface.answer({ access: request.answerAccess, channelId, threadKey, authorId: userId, slug: request.slug, isDM: request.isDM,
      workspaceId: person.workspaceId, botUserId: person.botUserId, preview: status?.answerPreviewStarted, text: result.content || "", footer: footerText(result) });
    const outcome = await deliverTurnAnswer(answer, request.runId, async () => {
      try { await deps.record({ channelId, slug: request.slug, authorId: userId, engine: result.engine, taskKind: request.taskKind, result }); } catch { /* best-effort accounting */ }
      if (stopped() || !status?.ownsFinal) await status?.stop?.().catch(() => {});
      return stopped() ? "cancel" : preserved() ? "defer" : "send";
    }, async () => {
      if (stopped()) return false;
      if (status?.ownsFinal) await status.finalize(result);
      else await (deps.deliver || surface.deliver)(client, { channel: channelId, threadKey, result, footer: true });
    }, { signal: controller.signal, cancelled: stopped });
    return outcome === "cancelled" ? { result: null, failure: "stopped" } : { result, failure: "" };
  }

  /** Mark a thread Done for its starter; every access check is re-run by the surface. */
  function markDone(person: Person, { channelId, threadKey, assertCurrent }: { channelId: string; threadKey: string; assertCurrent?: () => void }) {
    return (deps.markDone || surfaceOf(channelId).markDone)(person.client, { channelId, threadKey, userId: person.userId, assertCurrent });
  }

  return { format, parseId, list, allowed, admit, resolveChannel, messages, read, openThread, reserve, release, run, markDone };
}

export type ConversationService = ReturnType<typeof createConversationService>;

let shared: ConversationService | null = null;
/** The daemon's one service, on the real queue, runner and surfaces. */
export function conversationService() { return shared ||= createConversationService(); }
