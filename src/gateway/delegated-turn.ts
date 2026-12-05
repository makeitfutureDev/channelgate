// A delegated request: a person asks for work in one of their threads through an intermediary —
// the voice of a call, or the agent in their direct message — instead of typing in that thread.
// The request is accepted once, durably, and then waits on the thread's own queue like a typed
// message. It outlives the intermediary: after a restart a request that had not started is run
// under the person's CURRENT access, and one that had started is reported, never repeated.
import type { runQueue } from "./thread-turn-owner.ts";
import { finishActiveRun } from "./active-runs.js";
import { getDb } from "../db/index.js";
import { getChannelEntry } from "../config/store.js";
import { conversationSurface } from "../platforms/conversation-surface.ts";
import { platformOfConversation } from "../platforms/ids.js";
import { postNotice } from "../platforms/notify.js";
import { DEFAULT_PLATFORM, platformLabel } from "../platforms/registry.js";
import { personIdentities } from "./person-identities.ts";
import { DELEGATED_ORIGINS as DELEGATED_ORIGIN_LIST, type DelegatedOrigin } from "./origins.ts";

export const VOICE_CALL_ORIGIN = "voice_call";
export const DM_REQUEST_ORIGIN = "dm_request";

/** How an intermediary's request is worded where people read it. */
export type RequestWords = {
  /** The line prefix in the thread, e.g. "🎙️" and "voice call". */
  icon: string; via: string;
  /** "spoken request", "voice-call task", "voice request", "caller", "call". */
  request: string; task: string; queued: string; who: string; intermediary: string;
};

// Everything that differs between the intermediaries, in one table: how the work is accounted,
// which access a saved answer is re-checked under, how the request is worded in the thread, and
// what the thread is told after a restart.
const KINDS = Object.freeze({
  [VOICE_CALL_ORIGIN]: Object.freeze({
    taskKind: "voice-task", answerAccess: "voice" as const,
    words: Object.freeze({ icon: "🎙️", via: "voice call", request: "spoken request", task: "voice-call task", queued: "voice request", who: "caller", intermediary: "call" }) as RequestWords,
    unknownOutcome: "The gateway restarted after this voice task began. Its outcome is unknown. Check the thread before requesting it again.",
    accessLost: "The queued voice task could not resume under the caller's current access.",
  }),
  [DM_REQUEST_ORIGIN]: Object.freeze({
    taskKind: "dm-request", answerAccess: "delegated" as const,
    words: Object.freeze({ icon: "💬", via: "via direct message", request: "request", task: "request from a direct message", queued: "request", who: "requester", intermediary: "request" }) as RequestWords,
    unknownOutcome: "The gateway restarted after this request from a direct message began. Its outcome is unknown. Check the thread before requesting it again.",
    accessLost: "The queued request from a direct message could not resume under the requester's current access.",
  }),
} satisfies Record<DelegatedOrigin, unknown>); // an origin the table marks delegated needs its row here
export type DelegatedKind = (typeof KINDS)[keyof typeof KINDS];
// A view of the origin table (gateway/origins.ts): the origins whose `delegated` fact is set.
export const DELEGATED_ORIGINS: readonly string[] = DELEGATED_ORIGIN_LIST;
export const isDelegatedOrigin = (origin: unknown) => DELEGATED_ORIGINS.includes(String(origin || ""));
/** The facts of one delegated origin, or null for any other origin. */
export const delegatedKind = (origin: unknown): DelegatedKind | null =>
  isDelegatedOrigin(origin) ? KINDS[String(origin) as keyof typeof KINDS] : null;

export type DelegatedRequest = {
  id: string; channelId: string; threadKey: string; authorId: string; slug: string;
  workspaceId: string; botUserId?: string; isDM: boolean; text: string; origin?: string;
  /** What the engine receives when it is more than `text` (the request as the thread shows it). */
  engineText?: string;
  /** The account the person asked from, when `authorId` is a linked account they act through. */
  requestedBy?: string;
  /** Where a finished request is reported besides its own thread (the person's DM thread). */
  reportTo?: { channelId: string; threadKey: string; label: string } | null;
};

const originOf = (request: Pick<DelegatedRequest, "origin">) => {
  const origin = request.origin || VOICE_CALL_ORIGIN;
  if (!isDelegatedOrigin(origin)) throw new Error(`${origin} is not a delegated request origin`);
  return origin;
};
const originList = () => DELEGATED_ORIGINS.map((origin) => `'${origin}'`).join(",");

// INSERT-only keeps a duplicate callback from resetting the execution checkpoint on an
// already-running request. The checkpoint keeps its first name (`voiceExecutionStarted`) so a
// request accepted before an update still recovers after it.
export function saveDelegatedRequest(request: DelegatedRequest) {
  getDb().prepare("INSERT INTO active_runs(id,data) VALUES(?,?)").run(request.id, JSON.stringify({
    ...request, startedAt: new Date().toISOString(), origin: originOf(request), slackThreadTs: request.threadKey,
    voiceExecutionStarted: false,
  }));
}

export function beginDelegatedExecution(id: string) {
  return getDb().prepare(`UPDATE active_runs SET data=json_set(data,'$.voiceExecutionStarted',json('true'))
    WHERE id=? AND json_extract(data,'$.origin') IN (${originList()}) AND json_extract(data,'$.voiceExecutionStarted')=0`)
    .run(id).changes === 1;
}

// The gateway's connection to the chat system of one conversation. A request and the place its
// result is reported may be on different chat systems, so a client handed in is used only where
// it belongs: the default chat system's own turn recovery passes its client, and every other
// conversation is reached through its own live connection.
function clientFor(given: unknown, channelId: string) {
  const platform = platformOfConversation(channelId);
  // A connector names its chat system; a bare client is the default chat system's.
  const own = String((given as { platform?: unknown } | null)?.platform || DEFAULT_PLATFORM);
  if (given && own === platform) return given;
  return conversationSurface(platform).connection()?.client || null;
}

// The acting account's access to the thread, asked again: at the start of a run, on recovery,
// and before a saved answer is delivered late. `rec.threadKey` is the thread's session key.
export async function canResumeDelegated(client: unknown, rec: Pick<DelegatedRequest, "channelId" | "authorId" | "slug" | "threadKey" | "requestedBy">) {
  // Asked through a linked account: the link must still stand (an administrator can remove it).
  if (rec.requestedBy && rec.requestedBy !== rec.authorId && !(await personIdentities(rec.requestedBy)).some((identity) => identity.userId === rec.authorId)) return false;
  const entry = await getChannelEntry(rec.channelId);
  const platform = platformOfConversation(rec.channelId);
  const access = await conversationSurface(platform).access(clientFor(client, rec.channelId), rec.authorId);
  if (entry?.slug !== rec.slug || (!access.user.approved && !access.user.isAdmin)) return false;
  const allowed = await access.allows({ ...entry, channelId: rec.channelId }, rec.threadKey);
  if (access.unavailable) throw new Error(`${platformLabel(platform)} membership verification is temporarily unavailable.`);
  return allowed;
}

// Admission is synchronous through the durable write and queue claim, so the intermediary can be
// answered immediately afterwards even if a previous request occupies the thread.
export function reserveDelegatedTurn(queue: typeof runQueue, request: DelegatedRequest) {
  const origin = originOf(request);
  const key = request.slug + "::" + request.threadKey;
  const handle = { aborted: false, controller: new AbortController(), authorId: request.authorId,
    runId: request.id, origin, channelId: request.channelId, threadKey: request.threadKey,
    durable: true, voice: origin === VOICE_CALL_ORIGIN };
  saveDelegatedRequest({ ...request, origin });
  const acquired = queue.acquire(key, handle);
  if (!queue.hasRun(key, request.id)) {
    finishActiveRun(request.id);
    return { accepted: false as const, acquired };
  }
  return { accepted: true as const, handle, key, acquired };
}

// A request accepted before a restart takes its place in the thread's queue again. Its durable
// row already exists, so nothing is written; the checkpoint in it decides whether it may run.
export function resumeDelegatedTurn(queue: typeof runQueue, request: DelegatedRequest) {
  const origin = originOf(request);
  const key = request.slug + "::" + request.threadKey;
  const handle = { aborted: false, controller: new AbortController(), authorId: request.authorId,
    runId: request.id, origin, channelId: request.channelId, threadKey: request.threadKey,
    durable: true, recovery: true, voice: origin === VOICE_CALL_ORIGIN };
  return { handle, key, acquired: queue.acquire(key, handle) };
}

const REPORT_CHARS = 1_500;
type Post = (client: unknown, message: { conversationId: string; threadKey?: string; text: string }) => Promise<unknown>;

// A request asked from somewhere with a thread of its own (a direct message) says there how it
// ended: the answer itself stays in the thread it was asked for, this is the pointer back.
// The thread and the place it is reported to may be on different chat systems. Best-effort and
// never thrown: the work is already done and delivered where it belongs.
export async function reportDelegatedResult(client: unknown, rec: Pick<DelegatedRequest, "channelId" | "threadKey" | "reportTo">,
  outcome: { result?: { content?: string } | null; failure?: string }, { post = postNotice as Post }: { post?: Post } = {}) {
  const to = rec.reportTo;
  if (!to?.channelId || !to.threadKey) return false;
  try {
    const where = String(to.label || "that conversation");
    const link = await conversationSurface(platformOfConversation(rec.channelId)).link(clientFor(client, rec.channelId), rec.channelId, rec.threadKey).catch(() => "");
    const open = link ? ` ([open the thread](${link}))` : "";
    const content = String(outcome.result?.content || "").trim();
    const markdown = outcome.failure || !content
      ? `↩️ **The request in ${where} did not finish**${open}: ${String(outcome.failure || "it returned no answer").slice(0, 500)}`
      : `↩️ **Finished in ${where}**${open}\n\n${content.slice(0, REPORT_CHARS)}${content.length > REPORT_CHARS ? "…\n\n_The full answer is in the thread._" : ""}`;
    const home = clientFor(client, to.channelId);
    if (!home) return false;
    await post(home, { conversationId: to.channelId, threadKey: to.threadKey, text: conversationSurface(platformOfConversation(to.channelId)).format(markdown) });
    return true;
  } catch { return false; }
}
