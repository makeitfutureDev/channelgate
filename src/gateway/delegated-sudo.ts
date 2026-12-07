// A request asked through an intermediary never runs in a `/sudo` thread.
//
// `/sudo` is the posture of ONE thread for the messages an organization admin types there. A
// delegated request (gateway/origins.ts `delegated`: the agent in another conversation sending
// into a thread with my_conversations, or the voice of a call) is authored by the person but was
// typed by nobody in that thread, so it is refused there, never run on the host and never quietly
// run in the container instead. The rule is enforced twice: by the conversation service before
// anything is posted or queued (./conversations.ts), and by the run core before the runtime is
// resolved (./run-stages/settings.ts and ./run-stages/harness.ts).
import { getThreadSudo } from "./thread-engine.js";

/** The one sentence every door answers with. */
export const DELEGATED_SUDO_REFUSAL = "That thread runs directly on the server (/sudo). Requests sent from elsewhere are not run there: write in that thread yourself.";

/** True when the thread is a `/sudo` thread, so a delegated request must not run in it. */
export async function isSudoThread(slug: unknown, threadKey: unknown): Promise<boolean> {
  if (!slug || !threadKey) return false;
  return Boolean(await getThreadSudo(String(slug), String(threadKey)));
}
