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

export const VOICE_CALL_ORIGIN = "voice_call";
export const DM_REQUEST_ORIGIN = "dm_request";

// Everything that differs between the intermediaries, in one table: how the work is accounted,
// which access a saved answer is re-checked under, and what the thread is told after a restart.
const KINDS = Object.freeze({
  [VOICE_CALL_ORIGIN]: Object.freeze({
    taskKind: "voice-task", answerAccess: "voice" as const,
    unknownOutcome: "The gateway restarted after this voice task began. Its outcome is unknown. Check the thread before requesting it again.",
    accessLost: "The queued voice task could not resume under the caller's current access.",
  }),
  [DM_REQUEST_ORIGIN]: Object.freeze({
    taskKind: "dm-request", answerAccess: "delegated" as const,
    unknownOutcome: "The gateway restarted after this request from a direct message began. Its outcome is unknown. Check the thread before requesting it again.",
    accessLost: "The queued request from a direct message could not resume under the requester's current access.",
  }),
});
export type DelegatedKind = (typeof KINDS)[keyof typeof KINDS];
export const DELEGATED_ORIGINS = Object.freeze(Object.keys(KINDS));
export const isDelegatedOrigin = (origin: unknown) => DELEGATED_ORIGINS.includes(String(origin || ""));
/** The facts of one delegated origin, or null for any other origin. */
export const delegatedKind = (origin: unknown): DelegatedKind | null =>
  isDelegatedOrigin(origin) ? KINDS[String(origin) as keyof typeof KINDS] : null;

export type DelegatedRequest = {
  id: string; channelId: string; threadKey: string; authorId: string; slug: string;
  workspaceId: string; botUserId?: string; isDM: boolean; text: string; origin?: string;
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

// The person's access to the thread, asked again: at the start of a run, on recovery, and before
// a saved answer is delivered late.
export async function canResumeDelegated(client: unknown, rec: Pick<DelegatedRequest, "channelId" | "authorId" | "slug" | "threadKey">) {
  const entry = await getChannelEntry(rec.channelId);
  const access = await conversationSurface(platformOfConversation(rec.channelId)).access(client, rec.authorId);
  if (entry?.slug !== rec.slug || (!access.user.approved && !access.user.isAdmin)) return false;
  const allowed = await access.allows({ ...entry, channelId: rec.channelId }, rec.threadKey);
  if (access.unavailable) throw new Error("Slack membership verification is temporarily unavailable.");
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

const REPORT_CHARS = 1_500;
type Post = (client: unknown, message: { conversationId: string; threadKey?: string; text: string }) => Promise<unknown>;

// A request asked from somewhere with a thread of its own (a direct message) says there how it
// ended: the answer itself stays in the thread it was asked for, this is the pointer back.
// Best-effort and never thrown: the work is already done and delivered where it belongs.
export async function reportDelegatedResult(client: unknown, rec: Pick<DelegatedRequest, "channelId" | "threadKey" | "reportTo">,
  outcome: { result?: { content?: string } | null; failure?: string }, { post = postNotice as Post }: { post?: Post } = {}) {
  const to = rec.reportTo;
  if (!to?.channelId || !to.threadKey) return false;
  try {
    const where = String(to.label || "that conversation");
    const link = await conversationSurface(platformOfConversation(rec.channelId)).link(client, rec.channelId, rec.threadKey).catch(() => "");
    const open = link ? ` ([open the thread](${link}))` : "";
    const content = String(outcome.result?.content || "").trim();
    const markdown = outcome.failure || !content
      ? `↩️ **The request in ${where} did not finish**${open}: ${String(outcome.failure || "it returned no answer").slice(0, 500)}`
      : `↩️ **Finished in ${where}**${open}\n\n${content.slice(0, REPORT_CHARS)}${content.length > REPORT_CHARS ? "…\n\n_The full answer is in the thread._" : ""}`;
    await post(client, { conversationId: to.channelId, threadKey: to.threadKey, text: conversationSurface(platformOfConversation(to.channelId)).format(markdown) });
    return true;
  } catch { return false; }
}
