// One person's own conversations, worked from somewhere else.
//
// A voice call, the agent in a person's direct message and the Activity page all need the same
// five things for ONE person: list their conversations, search them, read one, send a request
// into one, and mark one Done. This module is the only implementation of those five. It knows no
// chat system: what differs per system (the access rule's inputs, reading a thread, the message
// markup, the progress card, the final delivery) comes from the surface that chat system
// registered in src/platforms/conversation-surface.ts.
//
// A person is every account an administrator linked for them (./person-identities.ts): one on
// each chat system. Where the person works FROM never matters. What matters is the conversation
// they work WITH: it is opened by the account they hold on that conversation's chat system, and
// `admit()` hands that account back as the `actor` every later step acts as.
//
// Nothing here widens access. Every operation is admitted by the Activity page's own rule for
// the acting account, asked again at each step that matters: when a conversation is opened, when
// a request leaves the queue, and before an answer saved across a restart is delivered.
//
// A request is posted visibly in the target thread under the person's name before anything runs,
// and its turn is authored by the acting account — exactly what a message typed there would be,
// in that channel's own container, mode, secrets and queue. A `/sudo` thread takes no request at
// all (./delegated-sudo.ts): sudo is for what an admin types in that thread, so `refuseSudo()`
// answers before anything is posted or queued, and `run()` asks again before it posts.
import { getProgressView } from "../config/settings.js";
import { getChannelEntry, getChannelMeta, getUser, listChannels } from "../config/store.js";
import { userReplyMentionsEnabled } from "../config/user-preferences.js";
import { postNotice } from "../platforms/notify.js";
import { conversationPlatforms, conversationSurface, hasConversationSurface, type ConversationRow, type SurfaceConnection } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { platformLabel } from "../platforms/registry.js";
import { finishActiveRun } from "./active-runs.js";
import { DELEGATED_SUDO_REFUSAL, isSudoThread } from "./delegated-sudo.ts";
import { sharedFilesNote } from "../platforms/format/shared-files.ts";
import { addConversationCounts, beyondCounts, conversationCounts, cutSentence, THREAD_INDEX_BOUND, type BeyondConversation } from "./conversation-counts.ts";
import { DELEGATED_CONTEXT_FETCH, NO_DELEGATED_CONTEXT, delegatedThreadContext, type DelegatedContext, type RequestCut } from "./delegated-thread-context.ts";
import { beginDelegatedExecution, reserveDelegatedTurn, type DelegatedRequest, type RequestWords } from "./delegated-turn.ts";
import { personIdentities, type PersonIdentity } from "./person-identities.ts";
import { footerText } from "./reply-stats.js";
import { runMessage } from "./run.js";
import { hasThreadSession } from "./sessions.js";
import { isForceStopping } from "./shutdown.js";
import { getThreadClean } from "./thread-engine.js";
import { runQueue } from "./thread-turn-owner.ts";
import { deliverTurnAnswer } from "./turn-answer.ts";
import { turnReplyCallbacks } from "./turn-replies.ts";
import type { TurnEvent } from "../engines/events.ts";
import type { DelegatedOrigin } from "./origins.ts";
import type { TurnRequest } from "./turn-request.ts";
import { recordUsage } from "./usage.js";

export const INITIAL_CONVERSATIONS = 8;
export const MAX_LISTED_CONVERSATIONS = 20;
export const MAX_REQUEST_CHARS = 4_000;
export const MAX_READ_MESSAGES = 40;
/** A conversation id is "<conversation>:<thread>", and both halves are long on some chat systems. */
export const MAX_CONVERSATION_ID_CHARS = 400;
export const CONVERSATION_STATUS_FILTERS = Object.freeze(["open", "working", "waiting", "error", "idle", "later", "done", "all"]);

/** One account of a person, with the gateway's connection to that account's chat system. A
 *  person without a client (a request recovered after a restart) acts through the live one. */
export type Person = { client?: unknown; userId: string; name?: string; workspaceId?: string; botUserId?: string;
  /** Set when this is a linked account the person acts through: the account they asked from.
   *  The link is asked again whenever this account's access is. */
  requestedBy?: string };
export type ListedConversation = { id: string; title: string; channel: string; status: string; lastActivity: string };
/** One place (a channel, or the person's own direct message with the agent) of every match, with
 *  how many of its threads match in all and how many are on the page. */
export type ListedPlace = { channel: string; direct: boolean; threads: number; listed: number };
export type NamedMessage = { from: string; text: string };

export type { RequestWords };

export type ConversationRequest = {
  runId: string; origin: string; channelId: string; slug: string; isDM: boolean; threadKey: string;
  /** What the thread shows. */
  shown: string;
  /** What the engine receives; a function is evaluated when the request leaves the queue. */
  text: string | (() => string);
  /** True when the visible request is already in the thread: its first message (a thread the
   *  request opened), or, with `requestedAt`, a request posted before a restart. */
  posted?: boolean;
  /** When an already posted request was accepted (epoch ms): the thread's earlier messages are
   *  the ones before it. Without it a posted request opened its thread and has none. */
  requestedAt?: number;
  /** Where the request came from, linked under it in the thread: the hub of the call or chat. */
  via?: Via | null;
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
  onEvent?: (event: TurnEvent) => void;
  /** The engine finished or failed; the answer has not been delivered yet. */
  onSettled?: () => void;
};

export type RequestOutcome = { preserved: true } | { preserved?: false; result: any; failure: string };

type Reservation = { handle: any; acquired: Promise<unknown> };
type Surface = ReturnType<typeof conversationSurface>;
type Posted = { messageId?: string; threadKey?: string; conversationId?: string } | null | undefined;
type Deps = {
  runner: (args: TurnRequest) => Promise<any>; queue: typeof runQueue;
  record: (row: Record<string, unknown>) => Promise<unknown>;
  post: (client: unknown, message: { conversationId: string; threadKey?: string; text: string; persona?: Persona | null }) => Promise<Posted>;
  loadEntry: (channelId: string) => Promise<any>; loadUser: (userId: string) => Promise<any>; channels: () => Promise<any[]>; now: () => number;
  /** A conversation's stored metadata (the direct message's owner is `dmUserId`). */
  loadMeta: (slug: string) => Promise<any>;
  /** Every account of the person, the asked one first. */
  identities: (userId: string) => Promise<PersonIdentity[]>;
  /** The gateway's live connection to one chat system, or null while it is down. */
  connection: (platform: string) => SurfaceConnection | null;
  // Per-surface operations. Left out, each comes from the surface of the conversation's chat system.
  progress?: Surface["progress"]; deliver?: Surface["deliver"]; directory?: Surface["directory"];
  access?: Surface["access"]; readThread?: Surface["readThread"]; snapshot?: Surface["snapshot"]; channelThreads?: Surface["channelThreads"];
  recordRequest?: Surface["recordRequest"]; markDone?: Surface["markDone"]; indexOpenedThread?: Surface["indexOpenedThread"];
  persona?: Surface["persona"]; link?: Surface["link"];
  /** True for a `/sudo` thread, where no delegated request runs. */
  isSudo: (slug: string, threadKey: string) => Promise<boolean>;
  /** True once the thread has had an engine session (the marker a typed message's replay asks). */
  hasSession: (slug: string, threadKey: string) => Promise<boolean>;
  /** True for a `/clean` session, which is handed no earlier messages. */
  isClean: (slug: string, threadKey: string) => Promise<unknown>;
};

/** The call or chat a request was sent from, as the thread shows it: "↪ from [voice call](link)". */
export type Via = { label: string; link?: string };

/** How a request posted for a person is shown: their name and picture, or the plain line. */
type Persona = { username: string; iconUrl?: string; userId?: string; fallbackText: string };

const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const bare = (name: unknown) => String(name || "").replace(/^#/, "");
const isDirect = (entry: any) => Boolean(entry?.isDM || entry?.type === "im");

export const channelLabel = (entry: any, channelId: string) => isDirect(entry) ? "your direct messages" : `#${bare(entry?.name || channelId)}`;

// "direct messages", "my DM", "personal conversation", "mesajele directe": the person's own direct
// message with the agent, asked for by what it is rather than by a name. A direct message has no
// channel name, and the Activity page labels it "Personal conversation with <name>", so a voice
// caller who says "my direct messages" must still reach it.
const DIRECT_WORDS = [
  /^(?:direct|private|personal)(?: (?:messages?|chats?|conversations?|dms?))?$/,
  /^(?:dms?|ims?)$/,
  /^personal conversation with .+$/,
  /^(?:messages?|chats?|conversations?|dms?) with (?:you|the agent|the bot|the assistant|me)$/,
  /^(?:mesaj|mesaje|mesajele|mesajul)(?: (?:direct|directe|privat|private|personal|personale))$/,
  /^(?:conversatia|conversatie|conversatii|conversatiile|discutia|discutie)(?: (?:personala|privata|directa))$/,
];
export function isDirectRequest(wanted: unknown): boolean {
  const text = String(wanted ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[#"'“”‘’.!?]/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:in |to |into )?(?:the |my |your |our |me |mele |mea |meu )*/, "")
    .replace(/ (?:channel|thread|conversation|chat|inbox|cu tine|mele|mea|meu)$/, "").trim();
  return Boolean(text) && DIRECT_WORDS.some((re) => re.test(text));
}

export const sameChannel = (needle: unknown, channelId: unknown, name: unknown) => {
  const wanted = bare(String(needle || "").trim()).toLowerCase();
  if (!wanted) return true;
  return String(channelId || "").toLowerCase() === wanted || bare(name).toLowerCase().includes(wanted);
};

/** The needle is this channel's whole name (or its id), not a part of it. */
export const isChannelNamed = (needle: unknown, channelId: unknown, name: unknown) => {
  const wanted = bare(String(needle || "").trim()).toLowerCase();
  return Boolean(wanted) && (String(channelId || "").toLowerCase() === wanted || bare(name).toLowerCase() === wanted);
};

// A spoken spelling can separate initials and digits that a stored channel name joins.
const spokenDigits = new Map("zero one two three four five six seven eight nine".split(" ").map((word, i) => [word, String(i)]));
function spokenChannelName(name: unknown): string {
  return bare(name).toLowerCase().split(/[\s_-]+/).map((word) => spokenDigits.get(word) ?? word).join("");
}

// "general · Microsoft Teams", "general (teams)", "general on google chat": a channel named with
// its chat system, the way list() labels it for a person who is on more than one.
const SYSTEM_SUFFIX = /^(.+?)\s*(?:·|\(|\s(?:on|in)\s)\s*([a-z][a-z ]{2,30}?)\s*\)?$/i;
function splitSystem(wanted: string): { name: string; platform: string } {
  const match = SYSTEM_SUFFIX.exec(wanted);
  const system = match?.[2].trim().toLowerCase() || "";
  const platform = system ? conversationPlatforms().find((id) => id === system || platformLabel(id).toLowerCase() === system
    || platformLabel(id).toLowerCase().split(" ").includes(system)) || "" : "";
  return platform ? { name: match![1].trim(), platform } : { name: wanted, platform: "" };
}

export function createConversationService(overrides: Partial<Deps> = {}) {
  const deps: Deps = { runner: runMessage as Deps["runner"], queue: runQueue, record: recordUsage as Deps["record"], post: postNotice as Deps["post"],
    loadEntry: getChannelEntry, loadUser: getUser, channels: listChannels, loadMeta: getChannelMeta, now: Date.now,
    identities: personIdentities, isSudo: isSudoThread, hasSession: hasThreadSession, isClean: getThreadClean, connection: (platform) => conversationSurface(platform).connection(),
    // An option passed as undefined means "the default", as it does for a function parameter.
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
  const surfaceOf = (channelId: string) => conversationSurface(platformOfConversation(channelId));
  const access = (person: Person, channelId: string) => (deps.access || surfaceOf(channelId).access)(person.client, person.userId);
  const offline = (platform: string) => httpError(503, `${platformLabel(platform)} is not connected right now. Try again in a moment.`);

  /** The person acting as one of their accounts, through that account's chat system; null while it is down. */
  function actorFor(person: Person, identity: PersonIdentity): Person | null {
    if (identity.userId === person.userId && person.client) return person;
    const live = deps.connection(identity.platform);
    return live?.client ? { client: live.client, userId: identity.userId, name: person.name, workspaceId: live.workspaceId || "", botUserId: live.botUserId || "",
      ...(identity.userId !== person.userId ? { requestedBy: person.requestedBy || person.userId } : {}) } : null;
  }

  /** The account the person opens this conversation with: the one they hold on its chat system
   *  that is allowed in right now. Null when none is; 503 when that chat system is down. */
  async function actorIn(person: Person, entry: any, channelId: string, threadKey = "") {
    const platform = platformOfConversation(channelId);
    conversationSurface(platform);
    let down = false, unsure = false;
    for (const identity of await deps.identities(person.userId)) {
      if (identity.platform !== platform) continue;
      const actor = actorFor(person, identity);
      if (!actor) { down = true; continue; }
      const checked = await check(actor, entry, channelId, threadKey);
      if (checked.ok) return actor;
      if (checked.unavailable) unsure = true;
    }
    if (down) throw offline(platform);
    // Access that could not be checked is not a refusal: say so instead of "not yours".
    if (unsure) throw httpError(503, `${platformLabel(platform)} could not confirm your access right now. Try again in a moment.`);
    return null;
  }

  /** Markdown as one message in the conversation's own markup. */
  function format(channelId: string, markdown: string) { return surfaceOf(channelId).format(markdown); }

  /** Post Markdown in a conversation, in its own markup. */
  function say(person: Person, channelId: string, threadKey: string, markdown: string) {
    return deps.post(person.client, { conversationId: channelId, threadKey: threadKey || "", text: format(channelId, markdown) });
  }

  /** "<conversation>:<thread>" as list() hands it out, or null. */
  function parseId(id: string) {
    const text = clean(id, MAX_CONVERSATION_ID_CHARS);
    for (const platform of conversationPlatforms()) {
      const parsed = conversationSurface(platform).parseId(text);
      if (parsed) return parsed;
    }
    return null;
  }

  /** The person's own conversations on every chat system they have an account on, most recent
   *  first — each account's Activity list, never wider. `thread` ("<conversation>:<thread>")
   *  narrows the list to that one conversation before the page is cut, so an exact lookup finds
   *  an older thread however many newer ones the person has. */
  async function list(person: Person, { status = "open", channel = "", query = "", limit = INITIAL_CONVERSATIONS, everything = false, channelId = "", thread = "", places = false }: { status?: string; channel?: string; query?: string; limit?: unknown; everything?: boolean; channelId?: string; thread?: string; places?: boolean } = {}) {
    if (everything) return listChannel(person, channelId || (await resolveChannel(channel, person)).channelId, { status, query, limit });
    const filter = CONVERSATION_STATUS_FILTERS.includes(status) ? status : "open";
    const exact = clean(thread, MAX_CONVERSATION_ID_CHARS);
    // `thread` narrows each chat system's read itself, so an exact lookup reaches a thread past
    // its bound; `search` runs over the whole index there too.
    const requested = { filter: filter === "all" ? "all-statuses" : filter === "open" ? "all" : filter, search: clean(query, 200), pageSize: THREAD_INDEX_BOUND,
      ...(exact ? { thread: exact } : {}) };
    const identities = (await deps.identities(person.userId)).filter((identity) => hasConversationSurface(identity.platform));
    const several = new Set(identities.map((identity) => identity.platform)).size > 1;
    const wanted = several ? splitSystem(clean(channel, 80)) : { name: clean(channel, 80), platform: "" };
    const found = new Map<string, ConversationRow & { platform: string }>();
    // The matching threads each read counted but did not list (past its bound), by conversation.
    const beyond: (BeyondConversation & { platform: string })[] = [];
    const errors: unknown[] = [];
    let unavailable = false, answered = 0;
    for (const identity of identities) {
      if (wanted.platform && identity.platform !== wanted.platform) continue;
      const actor = actorFor(person, identity);
      if (!actor) { unavailable = true; continue; }
      try {
        const data = await (deps.snapshot || conversationSurface(identity.platform).snapshot)(actor.client, actor.userId, requested);
        answered += 1;
        if (data?.unavailable) unavailable = true;
        for (const row of (data?.rows || []) as ConversationRow[]) {
          const id = `${row.channel_id}:${row.thread_ts}`;
          if (!found.has(id)) found.set(id, { ...row, platform: identity.platform });
        }
        for (const place of (Array.isArray(data?.beyond) ? data.beyond : []) as BeyondConversation[]) beyond.push({ ...place, platform: identity.platform });
      } catch (error) { errors.push(error); unavailable = true; }
    }
    // One chat system failing never hides the others; when every one failed, the failure is the answer.
    if (errors.length && !answered) throw errors[0];
    const direct = isDirectRequest(wanted.name);
    const isNamed = (row: { isDM?: unknown; channel_id: string; channelName?: unknown }) => (direct && Boolean(row.isDM)) || sameChannel(wanted.name, row.channel_id, String(row.channelName ?? ""));
    const named = [...found.values()].filter(isNamed);
    // A name that IS a channel's name means that channel alone, as resolve() reads it: "#team"
    // never lists "#team-archive" beside it. Part of a name still finds every channel holding it.
    const isOwn = (row: { isDM?: unknown; channel_id: string; channelName?: unknown }) => !row.isDM && isChannelNamed(wanted.name, row.channel_id, String(row.channelName ?? ""));
    const own = named.filter(isOwn);
    // The threads past a read's bound, narrowed to the same conversations as the rows.
    const beyondNamed = beyond.filter(isNamed);
    const beyondOwn = beyondNamed.filter(isOwn);
    const onlyOwn = own.length > 0 || beyondOwn.length > 0;
    const rows = (onlyOwn ? own : named)
      .filter((row) => !exact || `${row.channel_id}:${row.thread_ts}` === exact)
      .sort((a, b) => (b.last_message_ms || 0) - (a.last_message_ms || 0) || (Number(b.thread_ts) || 0) - (Number(a.thread_ts) || 0));
    const left = exact ? [] : onlyOwn ? beyondOwn : beyondNamed;
    const leftTotal = left.reduce((sum, place) => sum + place.total, 0);
    const size = Math.min(Math.max(Number(limit) || INITIAL_CONVERSATIONS, 1), MAX_LISTED_CONVERSATIONS);
    const where = (row: { isDM?: unknown; channelName?: unknown; platform: string }) => `${row.isDM ? String(row.channelName || "") : `#${bare(String(row.channelName ?? ""))}`}${several ? ` · ${platformLabel(row.platform)}` : ""}`;
    const conversations: ListedConversation[] = rows.slice(0, size).map((row) => ({
      id: `${row.channel_id}:${row.thread_ts}`, title: clean(row.title, 160) || "Untitled conversation", channel: where(row),
      status: String(row.status || ""), lastActivity: row.last_message_ms ? new Date(row.last_message_ms).toISOString().slice(0, 16).replace("T", " ") : "",
    }));
    // `counts`: every match by status, the Activity page's own count (./conversation-counts.ts),
    // with the matches a chat system's read counted past its bound. `total` is the real number;
    // `cut`, when a read was cut, says how many were read and how to reach the others.
    const total = rows.length + leftTotal;
    const counts = addConversationCounts(conversationCounts(rows), beyondCounts(left));
    return { conversations, total, counts, more: total > size, unavailable,
      ...(leftTotal ? { cut: { read: rows.length, total, say: cutSentence(rows.length, total, "search with a word from the title, or name the channel, to find older ones") } } : {}),
      ...(places ? { places: placesOf(rows, size, where, left) } : {}) };
  }

  // Every place of the matches, the person's own direct message first and then the most recently
  // active: a page cut by recency still names a place whose threads are all older than the cut
  // (the voice's list, where "including my personal messages" must find it). A place whose
  // threads are all past a read's bound is named too, with its count.
  function placesOf<Row extends ConversationRow & { platform: string }>(rows: Row[], size: number, where: (row: { isDM?: unknown; channelName?: unknown; platform: string }) => string,
    beyond: readonly (BeyondConversation & { platform: string })[] = []): ListedPlace[] {
    const byPlace = new Map<string, ListedPlace>();
    rows.forEach((row, index) => {
      const channel = where(row);
      const place = byPlace.get(channel) || { channel, direct: Boolean(row.isDM), threads: 0, listed: 0 };
      place.threads += 1;
      if (index < size) place.listed += 1;
      byPlace.set(channel, place);
    });
    for (const left of beyond) {
      const channel = where(left);
      const place = byPlace.get(channel) || { channel, direct: Boolean(left.isDM), threads: 0, listed: 0 };
      place.threads += left.total;
      byPlace.set(channel, place);
    }
    const all = [...byPlace.values()];
    return [...all.filter((place) => place.direct), ...all.filter((place) => !place.direct)];
  }

  /** EVERY thread the agent took part in within one channel that the person may see — not only
   *  their own: "search everything in this channel". Same row shape as list(). */
  async function listChannel(person: Person, channelId: string, { status = "open", query = "", limit = INITIAL_CONVERSATIONS }: { status?: string; query?: string; limit?: unknown } = {}) {
    const entry = await deps.loadEntry(channelId);
    if (!entry) throw httpError(404, "That conversation is not registered.");
    const platform = platformOfConversation(channelId);
    const read = deps.channelThreads || conversationSurface(platform).channelThreads;
    if (typeof read !== "function") throw httpError(501, `Searching every thread of a channel is not available on ${platformLabel(platform)} yet.`);
    const actor = await actorIn(person, entry, channelId, "");
    if (!actor) throw httpError(403, "You are not authorized to see that channel's conversations.");
    const filter = CONVERSATION_STATUS_FILTERS.includes(status) ? status : "open";
    // The read lists at most its bound and counts every match past it (the same rule as a person's
    // own list, ./conversation-counts.ts): the search runs over every thread before the bound.
    const data = await read(actor.client, actor.userId, channelId, { filter: filter === "all" ? "all-statuses" : filter === "open" ? "all" : filter, search: clean(query, 200), pageSize: THREAD_INDEX_BOUND });
    const rows = (data?.rows || []).sort((a, b) => (b.last_message_ms || 0) - (a.last_message_ms || 0) || (Number(b.thread_ts) || 0) - (Number(a.thread_ts) || 0));
    // Only this channel's own count past the bound: a read never hands back another conversation's.
    const left = (Array.isArray(data?.beyond) ? data.beyond : []).filter((place) => place?.channel_id === channelId);
    const leftTotal = left.reduce((sum, place) => sum + (Number.isSafeInteger(place.total) && place.total > 0 ? place.total : 0), 0);
    const size = Math.min(Math.max(Number(limit) || INITIAL_CONVERSATIONS, 1), MAX_LISTED_CONVERSATIONS);
    const label = channelLabel(entry, channelId);
    const conversations: ListedConversation[] = rows.slice(0, size).map((row) => ({
      id: `${row.channel_id}:${row.thread_ts}`, title: clean(row.title, 160) || "Untitled conversation", channel: label,
      status: String(row.status || ""), lastActivity: row.last_message_ms ? new Date(row.last_message_ms).toISOString().slice(0, 16).replace("T", " ") : "",
    }));
    const total = rows.length + leftTotal;
    const counts = addConversationCounts(conversationCounts(rows), beyondCounts(left));
    return { conversations, total, counts, more: total > size, unavailable: Boolean(data?.unavailable), everything: true,
      ...(leftTotal ? { cut: { read: rows.length, total, say: cutSentence(rows.length, total, "search with a word from the title to find older ones") } } : {}) };
  }

  /** The account that may work in a thread of a channel it can see, though the thread is not its
   *  own: the channel-wide rule behind "search everything in this channel". Null when none may. */
  async function channelActor(person: Person, entry: any, channelId: string, threadKey: string) {
    const platform = platformOfConversation(channelId);
    if (!threadKey) return null;
    for (const identity of await deps.identities(person.userId)) {
      if (identity.platform !== platform) continue;
      const actor = actorFor(person, identity);
      if (actor && await channelAllows(actor, channelId, threadKey)) return actor;
    }
    return null;
  }

  /** True when THIS account may work in the thread as one of a channel it can see. */
  async function channelAllows(person: Person, channelId: string, threadKey: string) {
    const read = deps.channelThreads || conversationSurface(platformOfConversation(channelId)).channelThreads;
    if (typeof read !== "function" || !threadKey || !await linked(person)) return false;
    const data = await read(person.client, person.userId, channelId, { filter: "all-statuses", threadKey, pageSize: 1 }).catch(() => null);
    return Boolean(data?.rows?.some((row) => row.channel_id === channelId && row.thread_ts === threadKey));
  }

  /** True while the account the person acts through is still linked to the one they asked from.
   *  An administrator who removes a link (or unapproves either account) ends it at once. */
  async function linked(person: Person) {
    if (!person.requestedBy || person.requestedBy === person.userId) return true;
    return (await deps.identities(person.requestedBy)).some((identity) => identity.userId === person.userId);
  }

  /** THIS account's access to the conversation (and thread) right now. `unavailable`: the chat
   *  system could not be asked, so a "no" is not an answer. */
  async function check(person: Person, entry: any, channelId: string, threadKey = "") {
    if (!entry || !await linked(person)) return { ok: false, unavailable: false };
    const ctx = await access(person, channelId);
    const ok = Boolean((ctx.user.approved || ctx.user.isAdmin) && await ctx.allows({ ...entry, channelId }, threadKey));
    return { ok, unavailable: !ok && Boolean(ctx.unavailable) };
  }

  /** True when THIS account may open the conversation (and thread) right now. */
  async function allowed(person: Person, entry: any, channelId: string, threadKey = "") {
    return (await check(person, entry, channelId, threadKey)).ok;
  }

  /** Admit the person to a conversation, or throw 404 (unknown) / 403 (not theirs to open).
   *  `actor` is the account that was admitted: every later step for this conversation acts as it. */
  async function admit(person: Person, channelId: string, threadKey = "", refusal = "You are not authorized to work in that conversation.", { channelWide = false }: { channelWide?: boolean } = {}) {
    const entry = await deps.loadEntry(channelId);
    if (!entry) throw httpError(404, "That conversation is not registered.");
    // Their own thread first; with `channelWide`, any agent thread of a channel they can see.
    const actor = await actorIn(person, entry, channelId, threadKey) || (channelWide ? await channelActor(person, entry, channelId, threadKey) : null);
    if (!actor) throw httpError(403, refusal);
    return { entry, channelName: channelLabel(entry, channelId), isDM: isDirect(entry), actor };
  }

  /** Refuse (403) a request into a `/sudo` thread, before anything is posted or queued. Every
   *  door that sends a request asks this; `run()` asks it again for the ones that waited. */
  async function refuseSudo(slug: string, threadKey: string) {
    if (threadKey && await deps.isSudo(slug, threadKey)) throw httpError(403, DELEGATED_SUDO_REFUSAL);
  }

  /** A channel by name or id, for opening a new conversation at its top level. Given the person,
   *  only the chat systems they have an account on are searched. */
  async function resolveChannel(wanted: string, person?: Person, { spoken = false } = {}) {
    const asked = clean(wanted, 80);
    if (!asked) throw new Error("Give a conversation id or a channel name.");
    const platforms = person ? new Set((await deps.identities(person.userId)).map((identity) => identity.platform)) : null;
    const channels = (await deps.channels()).filter((entry: any) => entry && !isDirect(entry) && !entry.archived && !entry.disabled
      && (!platforms || platforms.has(platformOfConversation(entry.channelId))));
    // A real channel named "personal" or "dm" keeps its name; otherwise those words mean the DM.
    const split = splitSystem(asked);
    const named = split.name;
    if (isDirectRequest(named) && !channels.some((entry: any) => bare(entry.name).toLowerCase() === bare(named).toLowerCase())) return ownDirect(asked, person);
    const search = (name: string, platform = "") => {
      const scoped = channels.filter((entry: any) => !platform || platformOfConversation(entry.channelId) === platform);
      const literal = bare(name).toLowerCase();
      const exact = scoped.filter((entry: any) => entry.channelId === name || bare(entry.name).toLowerCase() === literal);
      if (exact.length) return exact;
      if (spoken) {
        const key = spokenChannelName(name);
        const pronounced = scoped.filter((entry: any) => key && spokenChannelName(entry.name) === key);
        if (pronounced.length) return pronounced;
      }
      // Spoken multiword fragments historically searched hyphenated names.
      const fragment = spoken ? name.replace(/\s+/g, "-") : name;
      return scoped.filter((entry: any) => sameChannel(name, entry.channelId, entry.name)
        || (fragment !== name && sameChannel(fragment, entry.channelId, entry.name)));
    };
    const narrowed = split.platform ? search(split.name, split.platform) : [];
    const shown = narrowed.length ? narrowed : search(asked);
    if (shown.length === 1) return shown[0];
    if (!shown.length) throw new Error(`No channel named "${asked}".`);
    const mixed = new Set(shown.map((e: any) => platformOfConversation(e.channelId))).size > 1;
    throw new Error(`Several channels match "${asked}": ${shown.slice(0, 5).map((e: any) => `#${bare(e.name)}${mixed ? ` · ${platformLabel(platformOfConversation(e.channelId))}` : ""}`).join(", ")}.`
      + (mixed ? " Name the chat system too." : ""));
  }

  /** The person's OWN direct message with the agent on one of their chat systems: the stored owner
   *  (`dmUserId`) is the account they hold there. Never another person's direct message. */
  async function ownDirect(asked: string, person?: Person) {
    if (!person) throw new Error("Give a conversation id or a channel name.");
    const split = splitSystem(asked);
    const accounts = (await deps.identities(person.userId)).filter((identity) => !split.platform || identity.platform === split.platform);
    const owners = new Map(accounts.map((identity) => [identity.platform, identity.userId]));
    const mine: any[] = [];
    for (const entry of await deps.channels()) {
      if (!entry || !isDirect(entry) || entry.archived || entry.disabled || !entry.slug) continue;
      const owner = owners.get(platformOfConversation(entry.channelId));
      if (!owner) continue;
      const meta = await deps.loadMeta(entry.slug).catch(() => null);
      if (meta?.dmUserId && meta.dmUserId === owner) mine.push(entry);
    }
    if (mine.length === 1) return mine[0];
    if (!mine.length) throw new Error(`You have no direct message with the agent${split.platform ? ` on ${platformLabel(split.platform)}` : ""} yet. Send it a message there first.`);
    throw new Error(`You have a direct message with the agent on ${mine.map((entry) => platformLabel(platformOfConversation(entry.channelId))).join(" and ")}. Name the chat system too.`);
  }

  /** The most recent messages of a thread as `person` reads them, oldest first, with people named. */
  async function namedRows(person: Person, channelId: string, threadKey: string, { limit, requireNativeThread }: { limit?: number; requireNativeThread?: boolean } = {}) {
    const rows = await (deps.readThread || surfaceOf(channelId).readThread)(person.client, channelId, threadKey, { ...(limit ? { limit } : {}), ...(requireNativeThread ? { requireNativeThread } : {}), botUserId: person.botUserId });
    const names = new Map<string, string>();
    for (const row of rows) {
      if (row.from !== "agent" && !names.has(row.from)) names.set(row.from, clean(row.name || (await deps.loadUser(row.from).catch(() => null))?.name || "Member", 60));
    }
    return rows.map((row) => ({ ...row, sender: row.from === "agent" ? "Agent" : names.get(row.from) || "Member" }));
  }

  /** The most recent messages of an already admitted thread, oldest first, with people named. */
  async function messages(person: Person, channelId: string, threadKey: string, options: { limit?: number; requireNativeThread?: boolean } = {}) {
    // A long call keeps the account it was admitted with; the link behind it is asked every time.
    if (!await linked(person)) throw httpError(403, "You are not authorized to work in that conversation.");
    // A message's files are named in its text, as every replay names them (platforms/format/shared-files.ts).
    const named: NamedMessage[] = (await namedRows(person, channelId, threadKey, options))
      .map((row) => ({ from: row.sender, text: [row.text, sharedFilesNote(row.files)].filter(Boolean).join(" ") }));
    return { messages: named, text: named.map((row) => `${row.from}: ${row.text}`).join("\n") };
  }

  /** The thread's earlier messages for a delegated turn authored by `person`, the account whose
   *  access to the thread was just asked again: the excerpt now when the thread has never had a
   *  session, else a fetcher for the run core to call when it starts this author a fresh session
   *  (another lane, a harness switch, a healed session). See ./delegated-thread-context.ts. */
  function threadContext(person: Person, { channelId, slug, threadKey, cut }: { channelId: string; slug: string; threadKey: string; cut: RequestCut }): Promise<DelegatedContext> {
    return delegatedThreadContext({ slug, threadKey, cut, label: platformLabel(platformOfConversation(channelId)),
      read: () => namedRows(person, channelId, threadKey, { limit: DELEGATED_CONTEXT_FETCH }),
      hasSession: deps.hasSession, isClean: deps.isClean });
  }

  /** Admit, then read as the admitted account. */
  async function read(person: Person, channelId: string, threadKey: string, { limit = 15, channelWide = false }: { limit?: number; channelWide?: boolean } = {}) {
    const admitted = await admit(person, channelId, threadKey, undefined, { channelWide });
    const size = Math.min(Math.max(Number(limit) || 15, 1), MAX_READ_MESSAGES);
    return { conversation: admitted.channelName, ...(await messages(admitted.actor, channelId, threadKey, { limit: size })) };
  }

  const requestLine = (person: Person, channelId: string, words: RequestWords, shown: string) =>
    format(channelId, `${words.icon} **${person.name || "Someone"} (${words.via}):** ${shown}`);

  // The request as a message from the person: posted under their own name and picture where the
  // chat system allows it, so the thread reads as a conversation between them and the agent. The
  // icon stays in the text so it is still visible how the request arrived. Where it cannot (or
  // the lookup fails), the plain line that names them is the message.
  async function requestMessage(person: Person, channelId: string, words: RequestWords, shown: string, via: Via | null = null) {
    // The call or chat it came from, linked under the request so the thread leads back to the hub.
    const from = via?.label ? `\n\n_↪ from ${via.link ? `[${via.label}](${via.link})` : via.label}_` : "";
    const fallbackText = requestLine(person, channelId, words, shown) + (from ? format(channelId, from) : "");
    const lookup = deps.persona || surfaceOf(channelId).persona;
    let shownAs: { username?: string; iconUrl?: string } | null = null;
    if (typeof lookup === "function") {
      try { shownAs = await lookup(person.client, person.userId, person.name || ""); } catch { shownAs = null; }
    }
    const username = clean(shownAs?.username || "", 80);
    if (!username) return { text: fallbackText };
    const persona: Persona = { username, iconUrl: shownAs?.iconUrl || "", userId: person.userId, fallbackText };
    return { text: `${words.icon} ${format(channelId, shown + from)}`, persona };
  }

  /** Open a new thread in a channel with the request as its first, visible message. Returns the
   *  new thread's key. `person` is the admitted account. */
  async function openThread(person: Person, { channelId, slug, shown, words, via = null }: { channelId: string; slug: string; shown: string; words: RequestWords; via?: Via | null }) {
    const posted = await deps.post(person.client, { conversationId: channelId, ...(await requestMessage(person, channelId, words, shown, via)) });
    if (!posted?.messageId) throw httpError(502, "Could not post the request in the channel.");
    const key = await (deps.indexOpenedThread || surfaceOf(channelId).indexOpenedThread)(person.client,
      { channelId, slug, threadKey: posted.messageId, creatorId: person.userId, botUserId: person.botUserId, title: shown, posted });
    return String(key || posted.messageId);
  }

  /** Open a new thread in a channel with a message from the agent (a call's or chat's hub), owned
   *  by the person it is for, so it is in their Activity list. Returns the new thread's key. */
  async function openNote(person: Person, { channelId, slug, markdown, title }: { channelId: string; slug: string; markdown: string; title: string }) {
    const posted = await deps.post(person.client, { conversationId: channelId, text: format(channelId, markdown) });
    if (!posted?.messageId) throw httpError(502, "Could not post in the channel.");
    const key = await (deps.indexOpenedThread || surfaceOf(channelId).indexOpenedThread)(person.client,
      { channelId, slug, threadKey: posted.messageId, creatorId: person.userId, botUserId: person.botUserId, title, posted });
    return String(key || posted.messageId);
  }

  /** A link a person can open to reach the thread; "" when the chat system has none. */
  async function link(person: Person, channelId: string, threadKey: string) {
    try { return String(await (deps.link || surfaceOf(channelId).link)(person.client, channelId, threadKey) || ""); } catch { return ""; }
  }

  /** Accept a request durably and claim its place in the thread's queue. `person` is the admitted account. */
  function reserve(person: Person, request: Pick<ConversationRequest, "runId" | "origin" | "channelId" | "slug" | "isDM" | "threadKey" | "shown"> & { text?: ConversationRequest["text"]; reportTo?: DelegatedRequest["reportTo"] }) {
    // Kept for a restart: who asked (when it was through a linked account) and what the engine
    // was to receive, when that is fixed text rather than built when the request leaves the queue.
    const engineText = typeof request.text === "string" && request.text !== request.shown ? request.text : "";
    return reserveDelegatedTurn(deps.queue, { id: request.runId, origin: request.origin, slug: request.slug, channelId: request.channelId,
      threadKey: request.threadKey, authorId: person.userId, isDM: request.isDM, workspaceId: person.workspaceId || "", botUserId: person.botUserId,
      text: request.shown, ...(engineText ? { engineText } : {}),
      ...(person.requestedBy && person.requestedBy !== person.userId ? { requestedBy: person.requestedBy } : {}),
      ...(request.reportTo ? { reportTo: request.reportTo } : {}) });
  }

  /** Release a reservation after run() settled, however it settled. */
  async function release(reservation: { handle: any; key: string }, runId: string, { preserved = false } = {}) {
    const { handle, key } = reservation;
    if (handle.progress?.ownsFinal) await handle.progress.stop().catch(() => {});
    if (!preserved && (!isForceStopping() || handle.aborted)) finishActiveRun(runId);
    deps.queue.release(key, handle);
  }

  /** Post the request under the person's name, wait for the thread, run the turn as the admitted
   *  account (`person`) and deliver its answer in the thread. Never throws: a failure is the outcome. */
  async function run(person: Person, request: ConversationRequest, { handle, acquired }: Reservation, hooks: RequestHooks = {}): Promise<RequestOutcome> {
    const { client, userId } = person;
    const { channelId, threadKey, words } = request;
    const { controller } = handle;
    const surface = surfaceOf(channelId);
    const preserved = () => hooks.preserved?.() === true || isForceStopping();
    const gone = () => hooks.gone?.() === true;
    let status: any = null, result: any = null, failure = "";
    // A thread that became a `/sudo` thread before this request reached its turn to post (after a
    // reservation, or across a restart) refuses it here, before the request is posted. One that
    // became a sudo thread later, while the posted request waits in the thread's queue, is refused
    // after the wait below; the run core refuses it as well.
    if (await deps.isSudo(request.slug, threadKey).catch(() => true)) {
      hooks.onSettled?.();
      return { result: null, failure: DELEGATED_SUDO_REFUSAL };
    }
    try {
      // Where the request sits in the thread: the thread's earlier messages are the ones before it.
      const postedAt = deps.now();
      const posted = request.posted ? { messageId: threadKey }
        : await deps.post(client, { conversationId: channelId, threadKey, ...(await requestMessage(person, channelId, words, request.shown, request.via || null)) });
      if (!posted?.messageId) throw new Error(`Could not post the ${words.request} in the thread.`);
      const cut: RequestCut | null = !request.posted ? { messageId: String(posted.messageId), atMs: postedAt }
        : Number(request.requestedAt) > 0 ? { atMs: Number(request.requestedAt) } : null;
      await (deps.recordRequest || surface.recordRequest)(client, { channelId, threadKey, messageId: posted.messageId, userId, slug: request.slug, text: request.shown, assertCurrent: hooks.assertLive });
      controller.signal.throwIfAborted();
      await acquired;
      if (preserved()) return { preserved: true };
      // The request line is posted by now. A thread that became a `/sudo` thread while the request
      // waited behind a running turn is refused here, before any card or run; the run core would
      // refuse it too.
      if (await deps.isSudo(request.slug, threadKey).catch(() => true)) throw new Error(DELEGATED_SUDO_REFUSAL);
      if (handle.aborted || gone()) throw Object.assign(new Error(`${words.intermediary} ended before the task started`), { name: "AbortError" });
      hooks.onRunning?.();
      try {
        const dir = await (deps.directory || surface.directory)(client).catch(() => null);
        // Awaited: a chat system without a streamed card posts its working message first.
        status = handle.progress = await (deps.progress || surface.progress)(getProgressView(), client, channelId, threadKey, {
          isDM: request.isDM, authorId: userId, authorName: person.name || "", teamId: person.workspaceId || null, dir, menuOwnerId: userId,
          replyMentions: userReplyMentionsEnabled(await deps.loadUser(userId).catch(() => null)),
        });
      } catch { status = null; }
      try {
        let access = await check(person, await deps.loadEntry(channelId), channelId, threadKey);
        // A thread of a channel the person can see, found by a channel-wide search, is asked again by that rule.
        if (!access.ok && await channelAllows(person, channelId, threadKey)) access = { ok: true, unavailable: false };
        if (!access.ok) throw new Error(access.unavailable ? `The ${words.who}'s access to this thread could not be confirmed right now.` : `The ${words.who} no longer has access to this thread.`);
        // The thread's earlier messages, as a typed message's turn gets them: read now, as the
        // account just admitted, so they are what this person may read there. A thread the request
        // opened has none.
        const context = cut ? await threadContext(person, { channelId, slug: request.slug, threadKey, cut }) : NO_DELEGATED_CONTEXT;
        controller.signal.throwIfAborted();
        if (preserved()) return { preserved: true };
        if (!beginDelegatedExecution(request.runId)) throw new Error(`The ${words.queued} is no longer queued.`);
        result = await deps.runner({
          channelId, authorId: userId, workspaceId: person.workspaceId || "", threadKey,
          text: context.text + (typeof request.text === "function" ? request.text() : request.text),
          // A session the run core starts fresh in place of this thread's (another lane for this
          // author, a harness switch, a healed session) is handed the same earlier messages.
          getFallbackContext: context.fallback,
          ...(request.overrides ? { overrides: request.overrides } : {}),
          // A delegated origin by construction: reserve() admitted the request through
          // reserveDelegatedTurn, which refuses every other one, and runMessage checks it again.
          origin: request.origin as DelegatedOrigin, signal: controller.signal, progressReport: Boolean(status),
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
      if (!handle.aborted) await deps.post(client, { conversationId: channelId, threadKey, text: format(channelId, `⚠️ The ${words.task} could not run: ${clean(failure, 500)}`) }).catch(() => {});
      return { result: null, failure };
    }
    const stopped = () => handle.aborted || (!preserved() && (controller.signal.aborted || gone()));
    const answer = surface.answer({ access: request.answerAccess, client, channelId, threadKey, authorId: userId, slug: request.slug, isDM: request.isDM,
      workspaceId: person.workspaceId, botUserId: person.botUserId, preview: status?.answerPreviewStarted, placeholder: status?.placeholder, text: result.content || "", footer: footerText(result) });
    const outcome = await deliverTurnAnswer(answer, request.runId, async () => {
      try { await deps.record({ channelId, slug: request.slug, authorId: userId, engine: result.engine, taskKind: request.taskKind, result }); } catch { /* best-effort accounting */ }
      if (stopped() || !status?.ownsFinal) await status?.stop?.().catch(() => {});
      return stopped() ? "cancel" : preserved() ? "defer" : "send";
    }, async () => {
      if (stopped()) return false;
      if (status?.ownsFinal) await status.finalize(result);
      else await (deps.deliver || surface.deliver)(client, { channel: channelId, threadKey, result, footer: true });
    }, { signal: controller.signal, cancelled: stopped, handle });
    return outcome === "cancelled" ? { result: null, failure: "stopped" } : { result, failure: "" };
  }

  /** Mark a thread Done for its starter; every access check is re-run by the surface, which also
   *  words the refusal when none of the person's accounts may. */
  async function markDone(person: Person, { channelId, threadKey, assertCurrent }: { channelId: string; threadKey: string; assertCurrent?: () => void }) {
    const actor = await actorIn(person, await deps.loadEntry(channelId), channelId, threadKey) || person;
    return (deps.markDone || surfaceOf(channelId).markDone)(actor.client, { channelId, threadKey, userId: actor.userId, assertCurrent });
  }

  return { format, say, parseId, list, listChannel, allowed, admit, refuseSudo, resolveChannel, messages, read, threadContext, openThread, openNote, link, reserve, release, run, markDone };
}

export type ConversationService = ReturnType<typeof createConversationService>;

let shared: ConversationService | null = null;
/** The daemon's one service, on the real queue, runner and surfaces. */
export function conversationService() { return shared ||= createConversationService(); }
