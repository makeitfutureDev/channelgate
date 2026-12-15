// The request a person stopped, carried into their next message, for every chat system.
//
// A turn killed before completion may never have recorded the person's request in the harness's
// own resumable session, so the session resumes without it. The work in a session's queue lane
// therefore carries what it would leave behind (`StoppableWork`); the stop path of every chat
// system hands the work it interrupted to `rememberStoppedWork` at the moment it aborts it; and
// the next message in that session takes it, once, as a framed block ahead of its own prompt
// (`stoppedTurnContext`). A cleared session forgets it (`forgetStoppedTurn`). The rules are the
// store's (gateway/stopped-turns.js): one request per session, bounded, taken exactly once.
import { platformOr } from "../platforms/registry.js";
import { clearStoppedTurn, formatStoppedTurnContext, releaseStoppedTurn, saveStoppedTurn, takeStoppedTurn } from "./stopped-turns.js";

// What a queue handle carries so that stopping it can save the request it was working on.
export interface StoppableWork {
  authorId?: string;
  // Only a turn that resumes an existing session is replayed: a fresh session's first request
  // reaches the next message through the thread's own history instead.
  replayStoppedTurn?: boolean;
  projectWork?: boolean;
  // The request as the person made it (attachment notes included), without replayed context.
  stoppedPrompt?: string;
  attachments?: string[];
}
type Saved = { text?: string } | null;
const save = saveStoppedTurn as (record: { channelId: string; slug: string; threadKey: string; authorId: string; text: string; attachments: string[]; projectWork: boolean }) => boolean;
const format = formatStoppedTurnContext as (record: Saved, options?: { label?: string }) => string;
const take = takeStoppedTurn as (slug: string, threadKey: string, claimant?: string, projectWork?: boolean) => Saved;
const release = releaseStoppedTurn as (slug: string, threadKey: string, claimant: string) => boolean;
const label = (platform?: string) => (platformOr(platform) as { label: string }).label;

// The RUNNING work a stop just aborted. Queued work never started, so nothing is saved for it.
export function rememberStoppedWork(work: StoppableWork | null | undefined,
  { channelId, slug, sessionKey, stoppedBy = "" }: { channelId: string; slug: string; sessionKey: string; stoppedBy?: string }): boolean {
  if (!work?.replayStoppedTurn || !work.stoppedPrompt) return false;
  return save({ channelId, slug, threadKey: sessionKey, authorId: work.authorId || stoppedBy,
    text: work.stoppedPrompt, projectWork: work.projectWork === true, attachments: work.attachments || [] });
}

// The block to put ahead of the next message's prompt, or "". Taking it removes it.
//
// `requestId`: the taking turn's durable intake request, where a restart re-runs an interrupted
// turn from its original message (platforms/durable-inbox.js). That re-run prepares the prompt
// again, so the request stays with the turn until it settles (`settleStoppedTurnContext`) and the
// re-run carries the same block. A turn whose prompt is itself saved durably takes it outright.
export function stoppedTurnContext(slug: string, sessionKey: string, platform?: string, requestId = "", projectWork = false): string {
  return format(take(slug, sessionKey, requestId, projectWork), { label: label(platform) });
}
// The turn that took a request under `requestId` ended in this process, however it ended.
export function settleStoppedTurnContext(slug: string, sessionKey: string, requestId: string | undefined): boolean {
  return release(slug, sessionKey, requestId || "");
}

export function forgetStoppedTurn(slug: string, sessionKey: string): boolean {
  return clearStoppedTurn(slug, sessionKey);
}
