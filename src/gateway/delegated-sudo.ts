// A request asked through an intermediary never runs in a `/sudo` thread.
//
// `/sudo` is the posture of ONE thread for the messages an organization admin types there. A
// delegated request (./delegated-turn.ts: the agent in another conversation sending into a thread
// with send_to_my_conversation, or the voice of a call) is authored by the person but was typed by
// nobody in that thread, so it is refused there, never run on the host and never quietly run in
// the container instead. The rule is enforced twice: by the conversation service before anything
// is posted or queued (./conversations.ts), and by the run core before the runtime is resolved
// (./run.js).
//
// Dependency-free apart from the thread flag on purpose: run.js reads it, and the delegated-turn
// module would pull the chat delivery layer into the run core's imports. The origin list is the
// same as delegated-turn.ts DELEGATED_ORIGINS (test/delegated-sudo-refusal.test.ts pins it).
import { getThreadSudo } from "./thread-engine.js";

/** The one sentence every door answers with. */
export const DELEGATED_SUDO_REFUSAL = "That thread runs directly on the server (/sudo). Requests sent from elsewhere are not run there: write in that thread yourself.";

/** The origins of a request asked through an intermediary: a voice call's task and a request sent from another conversation. */
export const DELEGATED_RUN_ORIGINS: readonly string[] = Object.freeze(["voice_call", "dm_request"]);

/** True for a delegated origin: such a turn never gets a `/sudo` thread's host posture. */
export const isDelegatedRunOrigin = (origin: unknown) => DELEGATED_RUN_ORIGINS.includes(String(origin || ""));

/** True when the thread is a `/sudo` thread, so a delegated request must not run in it. */
export async function isSudoThread(slug: unknown, threadKey: unknown): Promise<boolean> {
  if (!slug || !threadKey) return false;
  return Boolean(await getThreadSudo(String(slug), String(threadKey)));
}
