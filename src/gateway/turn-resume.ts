// ONE bounded automatic resume after a harness process death, for every chat system. A
// recoverable death (engines/process-death.ts) does not surface an error the person would answer
// with "continue" anyway: the shared run step sends that turn itself, once, says so in the
// thread and records `run_auto_resume`. A second death falls through to the normal error path.
import { runDeathRecovery, type DeathRecovery } from "../engines/process-death.ts";
import { plainFailureText } from "../util/process-outcome.js";
import { isForceStopping } from "./shutdown.js";
import { logRunAutoResume, type TurnIdentity } from "./turn-hooks.ts";

type Awaitable<T> = T | Promise<T>;
const plain = plainFailureText as (value: unknown, maxChars?: number) => string;

export const CONTINUE_PROMPT =
  "The previous turn was interrupted mid-work (the process died — this resume is automatic). " +
  "Continue exactly where you left off. First check what was already completed (files on disk, " +
  "your earlier progress) before redoing anything.";

// What a chat system supplies for the resume: whether this turn may be resumed at all (never a
// stopped or steered one), and how the notice reaches the thread.
export interface TurnResume {
  eligible: () => boolean;
  notice: (text: string, error: unknown, mode: DeathRecovery) => Awaitable<unknown>;
}

// The request of the second attempt. "continue" resumes work the model already has (attachments
// included); "retry" resends the original message that never arrived.
export function resumedTurnRequest<Request extends { text?: unknown; attachments?: unknown }>(request: Request, mode: DeathRecovery | undefined): Request {
  if (mode !== "continue") return request;
  return { ...request, text: CONTINUE_PROMPT, attachments: [] };
}

export function autoResumeNotice(error: unknown, mode: DeathRecovery): string {
  const message = error && typeof error === "object" && "message" in error ? error.message : error;
  return `⚠️ _${plain(message)} — ${mode === "continue" ? "resuming automatically where it left off…" : "retrying automatically…"}_`;
}

// Run the turn; when its harness process died recoverably, audit it, tell the thread and run it
// once more in the mode the death calls for. Never while the daemon is exiting: the final sweep
// killed that process, nothing resumes in this one, and the turn's durable record is what the
// next start replays — a "resuming automatically" line here would be a promise nobody keeps.
export async function runWithAutoResume<Answer>(
  facts: TurnIdentity, resume: TurnResume | undefined, run: (mode?: DeathRecovery) => Awaitable<Answer>,
): Promise<Answer> {
  try {
    return await run();
  } catch (error) {
    const mode = !isForceStopping() && resume?.eligible() ? runDeathRecovery(error as Parameters<typeof runDeathRecovery>[0]) : null;
    if (!resume || !mode) throw error;
    await logRunAutoResume(facts, error, mode);
    await resume.notice(autoResumeNotice(error, mode), error, mode);
    return await run(mode);
  }
}
