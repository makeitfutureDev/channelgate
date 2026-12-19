// Commands which do real work stay in the normal foreground queue. Only the admitted message
// selects a mode, never text found in history, an attachment, a schedule or a quoted form reply.
import { recordSessionContext } from "./session-context.js";
import { recordUsage } from "./usage.js";
import { recordExchange } from "./chat-checkpoints.js";
export function workIntent(input) {
  const match = /^\/(goal|persistent|plan|learn|doctor)(?:\s+([\s\S]*))?$/i.exec(input?.trim() || "");
  if (!match)
    return null;
  const name = match[1].toLowerCase();
  const task = match[2]?.trim() || "";
  if (name === "doctor" && !/^(?:instructions|prompt-audit|fix)(?:\s|$)/i.test(task))
    return null;
  const goal = name === "goal" || name === "persistent";
  if (goal && (!task || (name === "goal" ? /^(status|stop|clear)$/i : /^(status|on|off)$/i).test(task)))
    return null;
  return { name, task, goal, review: !goal };
}
const review = {
  plan: "Explore the project, identify risks and decisions, and return a concrete implementation and verification plan for approval. Do not execute it.",
  learn: "Review corrections in this conversation. Propose only reusable lessons as scoped rules or skills. Give the rationale, exact destination and a proposed diff for approval. If there are no durable lessons, say so.",
  doctor: "Audit project and channel instructions and relevant skills. Find conflicting or outdated rules, duplicates, stale paths and content better loaded on demand. Give file and line evidence, estimated savings and a proposed diff for review. For fix, include exact corrective changes. Do not copy private guidance into public files.",
};
export function reviewDirective(name) {
  return "[Read-only review. Do not make changes, run writes or perform external actions. "
    + review[name]
    + " Respect managed blocks. When CLAUDE.md is assembled, target AGENTS.md, AGENTS.local.md and channel instructions separately. Do not edit generated files.]\n\n";
}
const goals = new Map();
const key = (channel, thread) => JSON.stringify([channel, thread]);
export function goalStatus(channel, thread, stop = false, actor, admin = false) {
  const running = goals.get(key(channel, thread));
  if (running && stop) {
    if (!admin && actor !== running.author) return "Only the goal author or an administrator can stop this goal.";
    running.controller.abort();
    return "Stopping this goal. Other queued requests and schedules are unchanged.";
  }
  return running ? `Goal active for ${Math.floor((Date.now() - running.started) / 1000)}s · gateway pass ${running.pass}/3. Use Stop to interrupt.`
    : "No running goal. Send /goal followed by a task and verifiable completion criteria.";
}
// Keep stop, budgets, usage and authorization on the ordinary pipeline for every continuation.
// No silence-based reruns, and no interpreting a failure or a question as permission to retry.
export async function runChatWork(request, run) {
  const intent = workIntent(request.chatInput);
  const id = key(request.channelId, request.threadKey);
  const progress = { author: request.authorId, started: Date.now(), pass: 1, controller: new AbortController() };
  if (intent?.goal) {
    const signal = progress.controller.signal;
    request = { ...request, signal: request.signal ? AbortSignal.any([request.signal, signal]) : signal };
  }
  if (intent?.goal)
    goals.set(id, progress);
  try {
    let next = request;
    for (;;) {
      const result = await run(next);
      if (request.chatInput) recordSessionContext(request.channelId, request.threadKey, result);
      if (!intent?.goal || !result?.sessionId || !result.content || result.engineError || result.refused ||
        result.engineRefused || result.interrupted || result.loopWakeup || result.completed === false ||
        !/\nCG_GOAL_CONTINUE\s*$/.test(result.content) || request.signal?.aborted) {
        recordExchange(request, result);
        return result;
      }
      if (progress.pass >= 3) {
        const ended = { ...result, content: result.content.replace(/\nCG_GOAL_CONTINUE\s*$/, "\n\nGoal still incomplete after three gateway passes. Review progress before continuing.") };
        recordExchange(request, ended);
        return ended;
      }
      await recordUsage({ channelId: request.channelId, slug: result.slug, authorId: request.authorId,
        engine: result.engine, model: result.model, taskKind: "interactive", result });
      request.signal?.throwIfAborted();
      progress.pass++;
      request.onEvent?.({ kind: "engine_note", text: `Continuing goal (pass ${progress.pass}/3)` });
      next = { ...request, attachments: [], earlierAttachments: [], forkSourceSessionId: "", getForkFallbackContext: null,
        text: "Continue the same goal from the previous pass. Check what already succeeded before acting. Original objective:\n" + intent.task };
    }
  }
  finally {
    if (goals.get(id) === progress)
      goals.delete(id);
  }
}
