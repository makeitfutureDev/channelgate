// The agent works with a person's conversations from somewhere else they chat with it: list
// them, read one, send a request into one, mark one Done — without the person connecting a chat
// account of their own. It is the conversation service (./conversations.ts) with one more
// intermediary, next to the voice of a call.
//
// Where the person chats decides the reach:
//   - in their OWN direct message: every conversation of theirs, on every chat system they have an
//     account on (./person-identities.ts);
//   - in a thread of a channel: that channel's threads only. That thread is the chat's hub.
// Listing shows the person's own threads (the Activity page's list); `everything` searches every
// thread the agent took part in within the channel, which the person may open because they can
// see the channel.
//
// Authority is the person, never the agent. The handler runs in the daemon and accepts only the
// identity the verified run capability carried; the person's message is the approval, so no card
// asks again — which is why a request is sent only from a turn the person's own message started
// (the capability's signed origin: the conversation's own chat-system foreground turn, or that
// message re-run after a restart), never from a schedule, a background agent, an automatic
// continuation or a request that was itself sent on their behalf. Every operation is admitted by the Activity page's rule for the account they hold
// where the conversation lives (or the channel-wide rule above), exactly as it is for a call. A
// request is posted visibly in the target thread under the person's name with a link back to the
// chat's hub — the chat's own thread in a channel, or one hub thread per channel for a chat in a
// direct message (./conversation-hubs.ts) — and the hub and the chat are told how it ended.
import crypto from "node:crypto";
import { getChannelEntry, getChannelMeta, getUser } from "../config/store.js";
import { conversationSurface } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { logEvent } from "../util/logger.js";
import { channelLabel, conversationService, MAX_CONVERSATION_ID_CHARS, MAX_REQUEST_CHARS, type ConversationService, type Person, type Via } from "./conversations.ts";
import { chatSession, createHubs, type Hubs } from "./conversation-hubs.ts";
import { DM_REQUEST_ORIGIN, delegatedKind, reportDelegatedResult } from "./delegated-turn.ts";
import { threadForkOrigin } from "./thread-fork-approvals.js";

export const DM_CONVERSATION_ACTIONS = Object.freeze(["list", "read", "send", "done"]);
export const MAX_REQUESTS_IN_FLIGHT = 5;

// Read when used, never at load: the delegated-turn module can sit on an import cycle with this one.
const kind = () => delegatedKind(DM_REQUEST_ORIGIN)!;
// Account, conversation and thread ids are long on some chat systems.
const ID_CHARS = 400;
const OWN_DM = "These tools work in your own direct message with the agent, or in a thread of a channel (for that channel's conversations).";
const IN_THREAD = "Use these tools inside a thread of this channel: that thread collects the requests and their outcomes.";
const NOTE = (name: string, from: string) => `[Chat note: ${name} sent this request from ${from} instead of typing it here. `
  + "Answer in this thread as you would answer their typed message. They are told the outcome where they asked.]";

type Connection = { client: unknown; workspaceId?: string; botUserId?: string } | null;
type Body = Record<string, unknown>;
type Deps = {
  service: ConversationService;
  /** The gateway's live connection to the direct message's chat system, or null while it is down. */
  connection: (platform: string) => Connection;
  loadEntry: (channelId: string) => Promise<any>; loadMeta: (slug: string) => Promise<any>; loadUser: (userId: string) => Promise<any>;
  log: (kind: string, data: Record<string, unknown>) => Promise<unknown>;
  report: typeof reportDelegatedResult; newId: () => string;
  hubs: Pick<Hubs, "ensure">;
};

// The origin of a person's own message re-run after a restart (gateway/active-runs.js). A delegated
// request and an automated turn keep their own origin when they are resumed.
const RECOVERY_ORIGIN = "recovery";
// What started a turn that may not send, in words a person reads. An origin missing here is still
// refused (the rule is the allowlist in ownMessage); this map only names what started it.
const STARTED_BY: Record<string, string> = {
  schedule: "a schedule",
  background_agent: "a background agent",
  continuation: "an automatic continuation of earlier work",
  dm_request: "a request sent on your behalf from another conversation",
  voice_call: "a task from a voice call",
  api_foreground: "the run API",
  agent_message: "another channel's agent",
  msteams_meeting_transcript: "a meeting transcript",
  ssh_session: "an SSH session",
  diagnosis: "the failure diagnosis",
  memory_review: "the memory review",
};

const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });
const isDirect = (entry: any) => Boolean(entry?.isDM || entry?.type === "im");

export function createDmConversations(overrides: Partial<Deps> = {}) {
  const deps = { service: overrides.service || conversationService(), connection: (platform) => conversationSurface(platform).connection(), loadEntry: getChannelEntry, loadMeta: getChannelMeta,
    loadUser: getUser, log: logEvent as Deps["log"], report: reportDelegatedResult, newId: () => crypto.randomUUID(),
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) } as Deps;
  const { service } = deps;
  deps.hubs ||= createHubs({ service });
  // Requests this daemon accepted and has not finished, per person: a runaway loop cannot queue
  // without bound, and a restart starts the count again (recovery owns what was queued before).
  const inFlight = new Map<string, number>();

  /** The person this turn acts for, from the verified run identity only, and where they chat:
   *  their own direct message (scope: everything of theirs) or a channel thread (scope: that channel). */
  async function caller(body: Body) {
    const userId = clean(body.createdBy, ID_CHARS), channelId = clean(body.channelId, ID_CHARS), threadKey = clean(body.threadKey, ID_CHARS);
    if (!userId || !channelId || body.principalTrusted !== true) throw refuse(403, OWN_DM);
    const entry = await deps.loadEntry(channelId);
    const meta = entry?.slug ? await deps.loadMeta(entry.slug) : null;
    if (!entry || entry.slug !== body.slug || !meta) throw refuse(403, OWN_DM);
    const direct = isDirect(entry);
    if (direct && meta.dmUserId !== userId) throw refuse(403, OWN_DM);
    const live = deps.connection(platformOfConversation(channelId));
    if (!live?.client) throw refuse(503, "The chat connection is not available right now. Try again in a moment.");
    const user = await deps.loadUser(userId).catch(() => null);
    const person: Person = { client: live.client, userId, name: clean(user?.name, 60) || "Someone", workspaceId: live.workspaceId || "", botUserId: live.botUserId || "" };
    // In a channel the person works with that channel's threads, so they must be allowed in it.
    if (!direct && !await service.allowed(person, entry, channelId, "")) throw refuse(403, "You are not authorized to work with this channel's conversations.");
    return { person, home: { channelId, threadKey, direct, label: channelLabel(entry, channelId) }, scope: direct ? "" : channelId };
  }

  /** A conversation the scope reaches: in a channel, only that channel's threads. */
  function inScope(scope: string, channelId: string) {
    if (scope && channelId !== scope) throw refuse(403, "From a channel you can work only with that channel's conversations. Ask in your direct message with the agent for the others.");
  }

  function target(id: unknown) {
    const parsed = service.parseId(clean(id, MAX_CONVERSATION_ID_CHARS));
    if (!parsed) throw refuse(400, "That is not a conversation id. Use an id from list_my_conversations.");
    return parsed;
  }

  async function list(body: Body) {
    const { person, scope } = await caller(body);
    const everything = body.everything === true;
    const status = clean(body.status, 20) || "open", query = clean(body.query, 200);
    if (everything) {
      let channelId = scope;
      if (!channelId) {
        const named = clean(body.channel, 80);
        if (!named) throw refuse(400, "Name the channel to search everything in.");
        channelId = (await service.resolveChannel(named, person).catch((error: any) => { throw refuse(404, error?.message || "That channel was not found."); })).channelId;
      }
      return { ok: true, ...(await service.listChannel(person, channelId, { status, query, limit: body.limit })) };
    }
    const listed = await service.list(person, { status, channel: scope || clean(body.channel, 80), query, limit: body.limit });
    return { ok: true, ...listed };
  }

  async function read(body: Body) {
    const { person, scope } = await caller(body);
    const { channelId, threadKey } = target(body.id);
    inScope(scope, channelId);
    const thread = await service.read(person, channelId, threadKey, { limit: Number(body.limit) || undefined, channelWide: true });
    return { ok: true, id: `${channelId}:${threadKey}`, conversation: thread.conversation, messages: thread.messages };
  }

  /** Sending needs the person's own message: refused, before anything is read, admitted, posted
   *  or reserved, for any other origin, and for a missing or unknown one. The origin is the one the
   *  run's verified capability carried (mcp/gateway-server.js sets it on every conversations call),
   *  never a tool argument. A person's own message is the foreground turn of the chat system the
   *  run's conversation is on, or that message re-run after a restart. */
  function ownMessage(body: Body) {
    const origin = typeof body.origin === "string" ? body.origin : "";
    const channelId = clean(body.channelId, ID_CHARS);
    const foreground = channelId ? threadForkOrigin(platformOfConversation(channelId)) : "";
    if (origin && (origin === foreground || origin === RECOVERY_ORIGIN)) return;
    const startedBy = Object.hasOwn(STARTED_BY, origin) ? STARTED_BY[origin] : "";
    throw refuse(403, "Requests to your other conversations are sent only when you ask for them yourself in a message. "
      + (startedBy ? `This turn was started by ${startedBy}, so nothing was sent.` : "This turn was not started by your own message, so nothing was sent."));
  }

  /** Everything a request needs before anything is posted: who asks, the words, and where they may go. */
  async function prepare(body: Body) {
    ownMessage(body);
    const { person, home, scope } = await caller(body);
    const shown = clean(body.request, MAX_REQUEST_CHARS);
    if (!shown) throw refuse(400, "The request was empty.");
    if (!home.threadKey) throw refuse(400, scope ? IN_THREAD : "This turn has no thread to report the result back to.");
    if ((inFlight.get(person.userId) || 0) >= MAX_REQUESTS_IN_FLIGHT) throw refuse(429, `${MAX_REQUESTS_IN_FLIGHT} of your requests are still running. Wait for one to finish.`);
    const byId = clean(body.id, MAX_CONVERSATION_ID_CHARS), byChannel = clean(body.channel, 80);
    if (Boolean(byId) === Boolean(byChannel)) throw refuse(400, "Name exactly one destination: `id` for an existing conversation, or `channel` to start a new one.");
    if (byId) {
      const { channelId, threadKey } = target(byId);
      inScope(scope, channelId);
      if (channelId === home.channelId && threadKey === home.threadKey) throw refuse(400, "That conversation is this one. Answer here instead.");
      const admitted = await service.admit(person, channelId, threadKey, "You are not authorized to send a request into that conversation.", { channelWide: true });
      // A `/sudo` thread takes no request from here: refused before the hub or the thread sees anything.
      await service.refuseSudo(admitted.entry.slug, threadKey);
      return { person, home, scope, shown, channelId, threadKey, admitted };
    }
    const entry = await service.resolveChannel(byChannel, person).catch((error: any) => { throw refuse(404, error?.message || "That channel was not found."); });
    inScope(scope, entry.channelId);
    const admitted = await service.admit(person, entry.channelId, "", "You are not authorized to start a conversation in that channel.");
    return { person, home, scope, shown, channelId: entry.channelId as string, threadKey: "", admitted };
  }

  /** The chat's hub for the destination channel: the chat's own thread in a channel, or this
   *  direct-message chat's hub thread in that channel (opened the first time). */
  async function hubFor(prepared: Awaited<ReturnType<typeof prepare>>) {
    const { person, home, scope, channelId, admitted } = prepared;
    if (scope) return { channelId: home.channelId, threadKey: home.threadKey, link: await service.link(person, home.channelId, home.threadKey), own: true };
    const dmLink = await service.link(person, home.channelId, home.threadKey);
    const name = person.name || "Someone";
    const hub = await deps.hubs.ensure(admitted.actor, { session: chatSession(home.channelId, home.threadKey), kind: "chat", channelId, slug: admitted.entry.slug,
      title: `${name}'s chat with the agent`,
      intro: `💬 **${name}'s chat with the agent** — requests ${name} sends into ${admitted.channelName} from ${dmLink ? `[their direct message](${dmLink})` : "their direct message"} are collected in this thread, each with how it ended.` });
    return { ...hub, own: false };
  }

  async function send(body: Body) {
    const prepared = await prepare(body);
    const { person, home, scope, shown, channelId, admitted } = prepared;
    // The account the person holds where the conversation lives: the request is posted, queued
    // and run as it.
    const { actor } = admitted;
    const hub = await hubFor(prepared);
    const via: Via = { label: "chat with the agent", link: hub.link };
    const words = scope ? { ...kind().words, via: "via chat" } : kind().words;
    let { threadKey } = prepared;
    const opened = !threadKey;
    if (opened) threadKey = await service.openThread(actor, { channelId, slug: admitted.entry.slug, shown, words, via });
    const runId = `dm:${deps.newId()}`;
    const label = admitted.channelName;
    const from = scope ? `another thread of this channel${hub.link ? ` (${hub.link})` : ""}` : "their direct message with the agent";
    const request = { runId, origin: DM_REQUEST_ORIGIN, channelId, slug: admitted.entry.slug as string, isDM: admitted.isDM, threadKey, shown,
      text: `${shown}\n\n${NOTE(person.name || "Someone", from)}`, posted: opened, via, taskKind: kind().taskKind,
      answerAccess: kind().answerAccess, words };
    // Told how it ended: the chat (a direct message, or the channel thread that is its own hub).
    const reportTo = { channelId: home.channelId, threadKey: home.threadKey, label };
    const reservation = service.reserve(actor, { ...request, reportTo });
    if (!reservation.accepted) {
      await reservation.acquired;
      throw refuse(409, "That thread could not take the request right now. Try again.");
    }
    inFlight.set(person.userId, (inFlight.get(person.userId) || 0) + 1);
    const targetLink = await service.link(actor, channelId, threadKey);
    // A direct message's hub in the destination channel records what was sent where.
    if (!hub.own) {
      await service.say(actor, hub.channelId, hub.threadKey, `💬 **${person.name || "Someone"}** → ${targetLink ? `[${opened ? "a new conversation" : "this conversation"}](${targetLink})` : opened ? "a new conversation" : "a conversation"}: ${shown}`).catch(() => {});
    }
    let preserved = false;
    // Not awaited: the request waits on the thread's own queue and may run for a long time. The
    // chat's turn ends now; the outcome is posted back where it was asked (and into the hub).
    void service.run(actor, request, reservation).then(async (outcome) => {
      if (outcome.preserved) { preserved = true; return; }
      const ended = { result: outcome.result, failure: outcome.failure === "stopped" ? "it was stopped" : outcome.failure };
      await deps.report(actor.client, { channelId, threadKey, reportTo }, ended);
      if (!hub.own) await deps.report(actor.client, { channelId, threadKey, reportTo: { channelId: hub.channelId, threadKey: hub.threadKey, label } }, ended);
    }).catch((error) => deps.log("dm_request_error", { runId, error: error?.name || "Error" }).catch(() => {}))
      .finally(() => {
        const left = (inFlight.get(person.userId) || 1) - 1;
        if (left > 0) inFlight.set(person.userId, left); else inFlight.delete(person.userId);
        return service.release(reservation, runId, { preserved });
      });
    await deps.log("dm_request", { runId, authorId: actor.userId, ...(actor.userId !== person.userId ? { requestedBy: person.userId } : {}), channel: channelId, threadKey, opened, from: scope ? "channel" : "dm", hub: hub.threadKey }).catch(() => {});
    return { ok: true, status: "started", id: `${channelId}:${threadKey}`, conversation: label, opened, ...(targetLink ? { link: targetLink } : {}), ...(!hub.own && hub.link ? { hub: hub.link } : {}) };
  }

  async function done(body: Body) {
    const { person, home, scope } = await caller(body);
    const { channelId, threadKey } = target(body.id);
    inScope(scope, channelId);
    if (channelId === home.channelId && threadKey === home.threadKey) throw refuse(400, "That is this conversation; it cannot be marked Done from inside its own turn.");
    const result = await service.markDone(person, { channelId, threadKey });
    return { ok: true, id: `${channelId}:${threadKey}`, ...result };
  }

  const actions: Record<string, (body: Body) => Promise<Record<string, unknown>>> = { list, read, send, done };

  /** The daemon IPC entry: never throws, a refusal is `{ ok: false, error }`. */
  async function handle(body: Body = {}) {
    const action = String(body?.action || "");
    if (!Object.hasOwn(actions, action)) return { ok: false, status: 400, error: `Unknown action "${clean(action, 40)}".` };
    try { return await actions[action](body); }
    catch (error: any) { return { ok: false, status: Number(error?.status) || 500, error: clean(error?.message || "The request could not be handled.", 400) }; }
  }

  return { handle, list, read, send, done };
}

export type DmConversations = ReturnType<typeof createDmConversations>;
