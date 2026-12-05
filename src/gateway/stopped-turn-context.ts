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
import { clearStoppedTurn, formatStoppedTurnContext, saveStoppedTurn, takeStoppedTurn } from "./stopped-turns.js";

// What a queue handle carries so that stopping it can save the request it was working on.
export interface StoppableWork {
  authorId?: string;
  // Only a turn that resumes an existing session is replayed: a fresh session's first request
  // reaches the next message through the thread's own history instead.
  replayStoppedTurn?: boolean;
  // The request as the person made it (attachment notes included), without replayed context.
  stoppedPrompt?: string;
  attachments?: string[];
}
type Saved = { text?: string } | null;
const save = saveStoppedTurn as (record: { channelId: string; slug: string; threadKey: string; authorId: string; text: string; attachments: string[] }) => boolean;
const format = formatStoppedTurnContext as (record: Saved, options?: { label?: string }) => string;
const label = (platform?: string) => (platformOr(platform) as { label: string }).label;

// The RUNNING work a stop just aborted. Queued work never started, so nothing is saved for it.
export function rememberStoppedWork(work: StoppableWork | null | undefined,
  { channelId, slug, sessionKey, stoppedBy = "" }: { channelId: string; slug: string; sessionKey: string; stoppedBy?: string }): boolean {
  if (!work?.replayStoppedTurn || !work.stoppedPrompt) return false;
  return save({ channelId, slug, threadKey: sessionKey, authorId: work.authorId || stoppedBy,
    text: work.stoppedPrompt, attachments: work.attachments || [] });
}

// The block to put ahead of the next message's prompt, or "". Taking it removes it.
export function stoppedTurnContext(slug: string, sessionKey: string, platform?: string): string {
  return format(takeStoppedTurn(slug, sessionKey) as Saved, { label: label(platform) });
}

export function forgetStoppedTurn(slug: string, sessionKey: string): boolean {
  return clearStoppedTurn(slug, sessionKey);
}
