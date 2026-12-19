// Isolated, read-only answers on the parent license. Run admission checks the source lane.
import { chatHistory } from "./chat-checkpoints.js";
import { randomUUID } from "node:crypto";
import { adapterFor, engineLabel, engineSupports } from "../engines/registry.js";
const reportsCumulativeSessionCost = engine => adapterFor(engine)?.cli === "claude";
import { getSession, getSessionEngine, forgetSideQuestionSession } from "./sessions.js";
import { getThreadEffort, getThreadModel } from "./thread-engine.js";
import { logEvent } from "../util/logger.js";
import { redactSecretValues } from "../util/redact.js";
export const SIDE_QUESTION_KEY_MARK = "::btw-";
export const SIDE_QUESTION_ORIGIN = "side_question";
/** How long a side question may take before it is given up (the fork is stopped). */
export const SIDE_QUESTION_TIMEOUT_MS = 5 * 60 * 1000;
/** Longest question accepted, in characters. */
export const SIDE_QUESTION_MAX_CHARS = 4000;
export const SIDE_QUESTION_USAGE = "Ask your question after the command, for example `/btw what is the failing test checking?` — I answer from this conversation while its work keeps running, and the answer is not added to it.";
export const SIDE_QUESTION_STARTED = "💬 Answering on the side — the work in this thread keeps running, and neither your question nor my answer becomes part of it.";
export const SIDE_QUESTION_NO_SESSION = "There is no conversation in this thread yet for a side question to look at. Send a normal message first; `/btw` asks about work that is already under way.";
export const SIDE_QUESTION_BUSY = "A side question is already being answered in this thread. Wait for its answer, then ask again.";
export const SIDE_QUESTION_TOO_LONG = `A side question can be at most ${SIDE_QUESTION_MAX_CHARS} characters. Send a normal message for a longer request.`;
/** The answer's first line: it tells everyone reading the thread that this was not a turn of the session. */
export const SIDE_ANSWER_LEAD = "💬 *Side answer* — not part of this thread's conversation:";
const sideAnswerText = (content) => `${SIDE_ANSWER_LEAD}\n\n${content}`;
const sideFailureText = (reason) => `⚠️ Your side question could not be answered: ${reason}`;
// What the fork is told, ahead of the question. It is a fork of a session that may be in the
// middle of a turn: the fork must answer, not pick the work up.
export function sideQuestionPrompt(question) {
  return "[Side question (`/btw`) from the person in this conversation. Answer it directly and briefly from the conversation so far. "
    + "Another turn of this conversation may still be running: do not continue, redo or finish its work, and do not start new work. "
    + "You may read files to answer, but change nothing. Your answer is shown beside the conversation and is NOT added to it.]\n\n"
    + question;
}
// One side question at a time per session: a second while the first is answered is refused.
const inFlight = new Set();
const flightKey = (channelId, sessionKey) => `${channelId}\u0000${sessionKey}`;
/** TEST SEAM. */
export const resetSideQuestions = () => inFlight.clear();
/** Why `engine` cannot take a side question, or "" when it can. */
export function sideQuestionUnsupported(engine) {
  if (!adapterFor(engine))
    return SIDE_QUESTION_NO_SESSION;
  return engineSupports(engine, "nativeFork") ? "" : `${engineLabel(engine)} cannot fork a conversation.`;
}
// Claude Code reports the SESSION's running total as a run's cost, and a fork inherits the whole
// history's total, including whatever the session's own turn has spent so far and not yet banked.
// No baseline in the ledger matches that moment, so the fork's own spend is priced from its own
// tokens (`usage`, the main loop's tokens of this run alone; a side question can start no subagent).
async function ownSpend(engine, result) {
  if (!reportsCumulativeSessionCost(engine))
    return result;
  const { priceClaudeTokens } = await import("./external-usage.js");
  const u = result.usage || {};
  const write1h = Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0;
  const write5m = Number(u.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (Number(u.cache_creation_input_tokens) || 0) - write1h)) || 0;
  const priced = priceClaudeTokens({
    input_tokens: u.input_tokens, cached_input_tokens: u.cache_read_input_tokens,
    cache_write_5m_tokens: write5m, cache_write_1h_tokens: write1h, output_tokens: u.output_tokens,
  }, String(result.runtimeModel || result.model || ""));
  const raw = result.raw && typeof result.raw === "object" ? { ...result.raw } : result.raw;
  if (raw && typeof raw === "object") {
    delete raw.total_cost_usd;
    delete raw.totalCostUSD;
    delete raw.modelUsage;
    delete raw.model_usage;
  }
  return { ...result, raw, costUSD: priced };
}
/**
 * Ask a side question about `sessionKey`. Checks that need no engine answer at once (`refused`);
 * otherwise the fork runs in the background and its answer, or why there is none, is posted
 * through `post`.
 */
export async function askSideQuestion(request) {
  const question = String(request.question || "").trim();
  if (!question)
    return { refused: SIDE_QUESTION_USAGE };
  if (question.length > SIDE_QUESTION_MAX_CHARS)
    return { refused: SIDE_QUESTION_TOO_LONG };
  const { channelId, slug, sessionKey, authorId } = request;
  if (!sessionKey)
    return { refused: SIDE_QUESTION_NO_SESSION };
  const sourceSessionId = await getSession(slug, sessionKey);
  const engine = await getSessionEngine(slug, sessionKey);
  if (!sourceSessionId || !engine)
    return { refused: SIDE_QUESTION_NO_SESSION };
  const unsupported = sideQuestionUnsupported(engine);
  if (unsupported && !chatHistory(channelId, sessionKey, authorId, slug, sourceSessionId)) {
    return { refused: unsupported + " No recent chat checkpoint is available for a text-only side answer." };
  }
  const key = flightKey(channelId, sessionKey);
  // The session's own pins apply: a side question runs on the model and effort the thread does.
  const [model, effort] = await Promise.all([getThreadModel(slug, sessionKey), getThreadEffort(slug, sessionKey)]);
  // From the in-flight check to registration nothing is awaited: a second question cannot slip in.
  if (inFlight.has(key))
    return { refused: SIDE_QUESTION_BUSY };
  inFlight.add(key);
  const done = runSideQuestion({ ...request, question, engine, sourceSessionId, model: String(model || ""), effort: String(effort || "") })
    .finally(() => inFlight.delete(key));
  return { started: true, done };
}
async function runSideQuestion({ channelId, slug, sessionKey, authorId, question, post, engine, sourceSessionId, model, effort, runMessage, recordUsage }) {
  const id = randomUUID().slice(0, 8);
  const forkKey = `${sessionKey}${SIDE_QUESTION_KEY_MARK}${id}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIDE_QUESTION_TIMEOUT_MS);
  timer.unref?.();
  const startedAt = Date.now();
  await logEvent("side_question_asked", { channel: channelId, author: authorId, slug, threadKey: sessionKey, engine, chars: question.length });
  try {
    const run = runMessage || (await import("./run.js")).runMessage;
    const history = engineSupports(engine, "nativeFork") ? "" : chatHistory(channelId, sessionKey, authorId, slug, sourceSessionId);
    if (!history && !engineSupports(engine, "nativeFork"))
      throw new Error("The source conversation changed.");
    const result = await run({
      channelId, authorId, text: history + sideQuestionPrompt(question),
      threadKey: forkKey, admissionThreadKey: sessionKey, settingsThreadKey: sessionKey,
      origin: SIDE_QUESTION_ORIGIN, forkSourceSessionId: sourceSessionId, preferCold: true,
      // The session's own license, as a per-run pin: nobody else can open its session.
      overrides: { engine, ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      signal: controller.signal,
    });
    const answered = result?.engine || engine;
    const record = recordUsage || (await import("./usage.js")).recordUsage;
    await record({ channelId, slug, authorId, engine: answered, model: result?.model || model, taskKind: "side-question", result: await ownSpend(answered, result || {}) })
      .catch(() => { });
    const content = String(result?.content || "").trim();
    if (result?.refused || result?.engineRefused || !content) {
      await post(content ? content : sideFailureText("the harness returned no answer."));
    }
    else {
      await post(sideAnswerText(content));
    }
    await logEvent("side_question_answered", { channel: channelId, author: authorId, slug, threadKey: sessionKey, engine: answered, durationMs: Date.now() - startedAt, chars: content.length });
  }
  catch (error) {
    const reason = controller.signal.aborted
      ? `it took longer than ${Math.round(SIDE_QUESTION_TIMEOUT_MS / 60_000)} minutes.`
      : redactSecretValues(String(error?.message || error || "unknown error"));
    await logEvent("side_question_failed", { channel: channelId, author: authorId, slug, threadKey: sessionKey, engine, error: reason });
    await post(error?.code === "side_question_refused" ? String(error.message) : sideFailureText(reason)).catch(() => { });
  }
  finally {
    clearTimeout(timer);
    // The fork's key held a session row only while it ran; it is no conversation of anyone's.
    await forgetSideQuestionSession(slug, forkKey).catch(() => { });
  }
}
