// The agent in a person's own direct message works with THAT person's conversations: list them,
// read one, send a request into one, mark one Done — without the person connecting a chat
// account of their own. It is the conversation service (./conversations.ts) with one more
// intermediary, next to the voice of a call.
//
// Authority is the person, never the agent. The handler runs in the daemon and accepts only the
// identity the verified run capability carried: the turn must be in a direct message, and that
// direct message must be the author's own. Which chat system that direct message is on does not
// matter: the person's conversations on every chat system they have an account on are theirs
// (./person-identities.ts). Every operation is then admitted by the Activity page's rule for the
// account they hold where the conversation lives, exactly as it is for a call. A request is
// posted visibly in the target thread under the person's name, its turn is authored by that
// account in that channel's own container, mode, secrets and queue, and the direct message is
// told how it ended.
import crypto from "node:crypto";
import { getChannelEntry, getChannelMeta, getUser } from "../config/store.js";
import { conversationSurface } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { logEvent } from "../util/logger.js";
import { conversationService, MAX_CONVERSATION_ID_CHARS, MAX_REQUEST_CHARS, type ConversationService, type Person } from "./conversations.ts";
import { DM_REQUEST_ORIGIN, delegatedKind, reportDelegatedResult } from "./delegated-turn.ts";

export const DM_CONVERSATION_ACTIONS = Object.freeze(["list", "read", "check", "send", "done"]);
export const MAX_REQUESTS_IN_FLIGHT = 5;

// Read when used, never at load: the delegated-turn module can sit on an import cycle with this one.
const kind = () => delegatedKind(DM_REQUEST_ORIGIN)!;
// Account, conversation and thread ids are long on some chat systems.
const ID_CHARS = 400;
const OWN_DM = "These tools work only in your own direct message with the agent.";
const NOTE = (name: string) => `[Direct message note: ${name} sent this request from their direct message with the agent instead of typing it here. `
  + "Answer in this thread as you would answer their typed message. They are told the outcome in their direct message.]";

type Connection = { client: unknown; workspaceId?: string; botUserId?: string } | null;
type Body = Record<string, unknown>;
type Deps = {
  service: ConversationService;
  /** The gateway's live connection to the direct message's chat system, or null while it is down. */
  connection: (platform: string) => Connection;
  loadEntry: (channelId: string) => Promise<any>; loadMeta: (slug: string) => Promise<any>; loadUser: (userId: string) => Promise<any>;
  log: (kind: string, data: Record<string, unknown>) => Promise<unknown>;
  report: typeof reportDelegatedResult; newId: () => string;
};

const clean = (value: unknown, max: number) => String(value ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim().slice(0, max);
const refuse = (status: number, message: string) => Object.assign(new Error(message), { status });
const isDirect = (entry: any) => Boolean(entry?.isDM || entry?.type === "im");

export function createDmConversations(overrides: Partial<Deps> = {}) {
  const deps: Deps = { service: overrides.service || conversationService(), connection: (platform) => conversationSurface(platform).connection(), loadEntry: getChannelEntry, loadMeta: getChannelMeta,
    loadUser: getUser, log: logEvent as Deps["log"], report: reportDelegatedResult, newId: () => crypto.randomUUID(),
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
  const { service } = deps;
  // Requests this daemon accepted and has not finished, per person: a runaway loop cannot queue
  // without bound, and a restart starts the count again (recovery owns what was queued before).
  const inFlight = new Map<string, number>();

  /** The person this turn acts for, from the verified run identity only. */
  async function caller(body: Body) {
    const userId = clean(body.createdBy, ID_CHARS), channelId = clean(body.channelId, ID_CHARS), threadKey = clean(body.threadKey, ID_CHARS);
    if (!userId || !channelId || body.principalTrusted !== true) throw refuse(403, OWN_DM);
    const entry = await deps.loadEntry(channelId);
    const meta = entry?.slug ? await deps.loadMeta(entry.slug) : null;
    if (!entry || entry.slug !== body.slug || !isDirect(entry) || !meta || meta.dmUserId !== userId) throw refuse(403, OWN_DM);
    const live = deps.connection(platformOfConversation(channelId));
    if (!live?.client) throw refuse(503, "The chat connection is not available right now. Try again in a moment.");
    const user = await deps.loadUser(userId).catch(() => null);
    const person: Person = { client: live.client, userId, name: clean(user?.name, 60) || "Someone", workspaceId: live.workspaceId || "", botUserId: live.botUserId || "" };
    return { person, home: { channelId, threadKey } };
  }

  function target(id: unknown) {
    const parsed = service.parseId(clean(id, MAX_CONVERSATION_ID_CHARS));
    if (!parsed) throw refuse(400, "That is not a conversation id. Use an id from list_my_conversations.");
    return parsed;
  }

  async function list(body: Body) {
    const { person } = await caller(body);
    const listed = await service.list(person, { status: clean(body.status, 20) || "open", channel: clean(body.channel, 80), query: clean(body.query, 200), limit: body.limit });
    return { ok: true, ...listed };
  }

  async function read(body: Body) {
    const { person } = await caller(body);
    const { channelId, threadKey } = target(body.id);
    const thread = await service.read(person, channelId, threadKey, { limit: Number(body.limit) || undefined });
    return { ok: true, id: `${channelId}:${threadKey}`, conversation: thread.conversation, messages: thread.messages };
  }

  /** Everything a request needs before anything is posted: who asks, the words, and where they may go. */
  async function prepare(body: Body) {
    const { person, home } = await caller(body);
    const shown = clean(body.request, MAX_REQUEST_CHARS);
    if (!shown) throw refuse(400, "The request was empty.");
    if (!home.threadKey) throw refuse(400, "This turn has no thread to report the result back to.");
    if ((inFlight.get(person.userId) || 0) >= MAX_REQUESTS_IN_FLIGHT) throw refuse(429, `${MAX_REQUESTS_IN_FLIGHT} of your requests are still running. Wait for one to finish.`);
    const byId = clean(body.id, MAX_CONVERSATION_ID_CHARS), byChannel = clean(body.channel, 80);
    if (Boolean(byId) === Boolean(byChannel)) throw refuse(400, "Name exactly one destination: `id` for an existing conversation, or `channel` to start a new one.");
    if (byId) {
      const { channelId, threadKey } = target(byId);
      if (channelId === home.channelId && threadKey === home.threadKey) throw refuse(400, "That conversation is this one. Answer here instead.");
      const admitted = await service.admit(person, channelId, threadKey, "You are not authorized to send a request into that conversation.");
      return { person, home, shown, channelId, threadKey, admitted };
    }
    const entry = await service.resolveChannel(byChannel, person).catch((error: any) => { throw refuse(404, error?.message || "That channel was not found."); });
    const admitted = await service.admit(person, entry.channelId, "", "You are not authorized to start a conversation in that channel.");
    return { person, home, shown, channelId: entry.channelId as string, threadKey: "", admitted };
  }

  /** Would this request be accepted? Posts nothing; the approval card asks before it is shown. */
  async function check(body: Body) {
    const { admitted, threadKey } = await prepare(body);
    return { ok: true, conversation: admitted.channelName, opens: !threadKey };
  }

  async function send(body: Body) {
    const prepared = await prepare(body);
    const { person, home, shown, channelId, admitted } = prepared;
    // The account the person holds where the conversation lives: the request is posted, queued
    // and run as it.
    const { actor } = admitted;
    let { threadKey } = prepared;
    const opened = !threadKey;
    if (opened) threadKey = await service.openThread(actor, { channelId, slug: admitted.entry.slug, shown, words: kind().words });
    const runId = `dm:${deps.newId()}`;
    const label = admitted.channelName;
    const request = { runId, origin: DM_REQUEST_ORIGIN, channelId, slug: admitted.entry.slug as string, isDM: admitted.isDM, threadKey, shown,
      text: `${shown}\n\n${NOTE(person.name || "Someone")}`, posted: opened, taskKind: kind().taskKind,
      answerAccess: kind().answerAccess, words: kind().words };
    const reportTo = { channelId: home.channelId, threadKey: home.threadKey, label };
    const reservation = service.reserve(actor, { ...request, reportTo });
    if (!reservation.accepted) {
      await reservation.acquired;
      throw refuse(409, "That thread could not take the request right now. Try again.");
    }
    inFlight.set(person.userId, (inFlight.get(person.userId) || 0) + 1);
    let preserved = false;
    // Not awaited: the request waits on the thread's own queue and may run for a long time. The
    // direct message's turn ends now; the outcome is posted back into its thread.
    void service.run(actor, request, reservation).then(async (outcome) => {
      if (outcome.preserved) { preserved = true; return; }
      await deps.report(actor.client, { channelId, threadKey, reportTo }, { result: outcome.result, failure: outcome.failure === "stopped" ? "it was stopped" : outcome.failure });
    }).catch((error) => deps.log("dm_request_error", { runId, error: error?.name || "Error" }).catch(() => {}))
      .finally(() => {
        const left = (inFlight.get(person.userId) || 1) - 1;
        if (left > 0) inFlight.set(person.userId, left); else inFlight.delete(person.userId);
        return service.release(reservation, runId, { preserved });
      });
    await deps.log("dm_request", { runId, authorId: actor.userId, ...(actor.userId !== person.userId ? { requestedBy: person.userId } : {}), channel: channelId, threadKey, opened }).catch(() => {});
    return { ok: true, status: "started", id: `${channelId}:${threadKey}`, conversation: label, opened };
  }

  async function done(body: Body) {
    const { person, home } = await caller(body);
    const { channelId, threadKey } = target(body.id);
    if (channelId === home.channelId && threadKey === home.threadKey) throw refuse(400, "That is this conversation; it cannot be marked Done from inside its own turn.");
    const result = await service.markDone(person, { channelId, threadKey });
    return { ok: true, id: `${channelId}:${threadKey}`, ...result };
  }

  const actions: Record<string, (body: Body) => Promise<Record<string, unknown>>> = { list, read, check, send, done };

  /** The daemon IPC entry: never throws, a refusal is `{ ok: false, error }`. */
  async function handle(body: Body = {}) {
    const action = String(body?.action || "");
    if (!Object.hasOwn(actions, action)) return { ok: false, status: 400, error: `Unknown action "${clean(action, 40)}".` };
    try { return await actions[action](body); }
    catch (error: any) { return { ok: false, status: Number(error?.status) || 500, error: clean(error?.message || "The request could not be handled.", 400) }; }
  }

  return { handle, list, read, check, send, done };
}

export type DmConversations = ReturnType<typeof createDmConversations>;
