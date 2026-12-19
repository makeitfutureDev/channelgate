// Stages 1 and 2 of a turn: is this a run at all, and who and where is it.
import { RUN_ORIGINS } from "../origins.ts";
import type { Origin } from "../origins.ts";
import { isApiPrincipal } from "../modes.js";
import { getChannelEntry } from "../../config/store.js";
import type { AfterOriginGate, ChannelEntry, OriginGateFacts, PrincipalFacts, TurnStart } from "./types.ts";

/** The session key a side question runs under: its own, beside the thread it asks about (gateway/side-question.ts). */
export const SIDE_QUESTION_KEY_MARK = "::btw-";

export async function originGate(ctx: TurnStart): Promise<OriginGateFacts> {
  const { origin, settingsThreadKey, threadKey, forkSourceSessionId } = ctx;
  // Fail closed before anything else: a run with no declared origin is a programming error, not a
  // default-to-interactive.
  if (!(RUN_ORIGINS as readonly string[]).includes(origin)) throw new Error(`runMessage requires a valid origin (got ${JSON.stringify(origin)}); one of: ${RUN_ORIGINS.join(", ")}`);
  // The thread whose own settings (gateway/thread-settings.js) this run uses: its own, or — for a
  // background agent and its continuation, which run on a synthetic `<thread>::agent-<id>` key —
  // the source thread the daemon recorded. Never an unrelated thread.
  const settingsKey = String(settingsThreadKey || threadKey || "");
  if (settingsThreadKey && settingsThreadKey !== threadKey && !String(threadKey || "").startsWith(`${settingsThreadKey}::`)) {
    throw new Error("A run's settings thread must be its own thread or the thread that launched it.");
  }
  // A side question only ever forks the session of the thread it was asked in, under a key of its
  // own beside that thread: it never runs in, or writes, the thread's own session.
  const sideQuestion = origin === "side_question";
  if (sideQuestion && (!forkSourceSessionId || !settingsThreadKey || !String(threadKey || "").startsWith(`${settingsThreadKey}${SIDE_QUESTION_KEY_MARK}`))) {
    throw new Error("A side question forks the session of the thread it was asked in, under its own key beside that thread.");
  }
  return { origin: origin as Origin, settingsKey, sideQuestion };
}

export async function resolvePrincipal(ctx: AfterOriginGate): Promise<PrincipalFacts> {
  const { authorId, channelId, text, seams } = ctx;
  let { untrustedPrincipal } = ctx;
  // The HTTP run API principal (config/api-principal.js): its key is an ADMIN credential, but no
  // person stands behind it. So it ranks as an admin (`rankUntrusted` stays false) while every
  // PERSONAL lookup — grants, secrets, Composio tokens, the capability's principal — is
  // withheld exactly as for an unauthenticated author. The same holds for the schedules and
  // background work it owns, whose later runs carry it as their author.
  const apiKeyPrincipal = isApiPrincipal(authorId);
  const rankUntrusted = Boolean(untrustedPrincipal) && !apiKeyPrincipal;
  if (apiKeyPrincipal) untrustedPrincipal = true;
  await seams.assertRuntimeCanStart();
  const entry = await getChannelEntry(channelId) as ChannelEntry | null;
  if (!entry) throw new Error(`channel ${channelId} is not registered`);

  // Subagent completion is enforced mechanically, not by instruction: the per-channel lockdown
  // installs a Stop hook (folders.js → hooks/stop-subagents.mjs) that blocks a Claude turn from
  // ending while background Agent/Task subagents are running; Codex's own orchestrator already
  // joins subagents before a turn completes. Work meant to OUTLIVE the turn goes through the
  // daemon's run_in_background / run_agent_in_background tools, which re-invoke the thread.
  const turnText = String(text ?? "");
  // Native commands must remain the entire prompt, including after durable boot recovery.
  const nativeCompact = /^\/compact(?:\s|$)/.test(turnText);
  return { apiKeyPrincipal, rankUntrusted, untrustedPrincipal, entry, turnText, nativeCompact };
}
