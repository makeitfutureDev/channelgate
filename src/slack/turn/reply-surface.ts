// What Slack supplies to the shared turn lifecycle (gateway/turn-lifecycle.ts) for one queue lane:
// its progress surface, its durable `active_runs` row, the harness-switch card, the failure notice
// and the answer's delivery (the streamed or chunked reply, its footer and menu, answer images,
// the Activity row, the follow-up record, the memory review and `/loop` pacing). Moved out of
// slackMessages.surface and slackMessages.answer in src/slack/message-pipeline.js, which still
// assembles the stages; the sequence around these ports is the lifecycle's.
import { slackAnswer, slackDeliveryIdentity } from "../../gateway/turn-answer.ts";
import { handledMessage, type Handled } from "../../gateway/message-flow.ts";
import type { TurnDelivery, TurnSurface, TurnUsageBank } from "../../gateway/turn-lifecycle.ts";
import { runtimeSwitchHint } from "../../gateway/runtime-switch-hint.ts";
import { TurnSetupFailure } from "../../gateway/turn-setup-failure.ts";
import { isEmptyResult } from "../../gateway/run.js";
import { runAdmissionRefusalKind } from "../../gateway/run-admission-result.js";
import { recordSlackThreadOutcome } from "../../gateway/slack-threads.js";
import { recordGatewayReply } from "../../gateway/followups.js";
import { applyLoopWakeup } from "../../gateway/loops.js";
import { harnessSwitchCard, offerHarnessSwitch } from "../../platforms/harness-switch-choice.ts";
import { postNoticeWithMenu } from "../../platforms/deliver.ts";
import { runDeathRecovery } from "../../engines/process-death.ts";
import { engineLabel } from "../../engines/registry.js";
import { plainFailureText } from "../../util/process-outcome.js";
import { mdToMrkdwn, resolveMentions } from "../format.js";
import { answerImageBlocks, shareAnswerImageFiles } from "../images.js";
import { postChunkedReply } from "../util.js";
import { footerButtons, footerText } from "../footer.js";
import { refreshCodeChannelDiff } from "../code-channels.js";
import { renderUiBlocks } from "../ui-render.ts";
import { holdForMembership } from "../membership-hold.ts";
import { fetchThreadContext } from "./thread-context.ts";
import type { PreparedSlackRun } from "./prepare-run.ts";
import type { SlackLane, SlackProgress, SlackTurn } from "./queue.ts";

/** What the run step answers (gateway/run.js runMessage), as the delivery reads it. */
export type SlackRunResult = {
  content?: string;
  engine?: string;
  costUSD?: unknown;
  durationMs?: unknown;
  loopWakeup?: unknown;
  interrupted?: boolean;
  engineError?: unknown;
  cwd?: string;
  [key: string]: unknown;
};
type Failure = { message?: string; details?: Record<string, unknown> } | null | undefined;
// The parts of JavaScript modules this stage uses. The types TypeScript infers from their
// destructuring defaults are narrower than what they accept.
const holdMessage = holdForMembership as unknown as (error: unknown, event: unknown, client: unknown, options: Record<string, unknown>) => Promise<boolean>;
const postReply = postChunkedReply as unknown as (client: unknown, channel: string, threadTs: string | undefined, md: string, footer: string, buttons: unknown, options: { answerBlocks: unknown }) => Promise<unknown>;
const shareImages = shareAnswerImageFiles as unknown as (request: { markdown: string; cwd?: string; channel: string; threadTs?: string }) => Promise<unknown>;
const replyFooterButtons = footerButtons as unknown as (result: SlackRunResult, options: { channel: string; threadTs?: string; authorId: string }) => unknown;

// What a failed turn says about moving it by hand: one sentence for every chat system
// (gateway/runtime-switch-hint.ts), here in Slack's words and as a line under the error. Returns
// "" for any other failure so ordinary errors stay unadorned. `engines` narrows the offer to an
// explicit id list (tests).
export function engineSwitchHint(err: unknown, { engines }: { engines?: string[] } = {}) {
  const hint = runtimeSwitchHint(err, { session: "thread", engines });
  return hint ? `\n_${hint}_` : "";
}

// A model the provider refuses is a SETTING that is wrong, not a run that was unlucky: retrying
// sends the same id again. Name the id and where it is changed — this is the one failure whose
// remedy is a configuration change the reader can make from the thread. Returns "" for anything
// else, so ordinary errors stay unadorned.
export function modelRemedyHint(err: Failure) {
  const details = err?.details || {};
  if (details.providerError !== true || details.providerKind !== "model_rejected") return "";
  const model = String(details.requestedModel || "").trim();
  const engine = details.engine ? engineLabel(details.engine) : "this harness";
  return `\n_${model ? `\`${model}\` is not a model ${engine} can run` : `${engine} refused the configured model`} — set a valid one for this channel with \`/model\`, or in the admin UI._`;
}

// What a failed turn says in the thread. Two rules it exists to keep: a provider's raw JSON
// response body is never what a person reads (plainFailureText unwraps the sentence inside it),
// and a failure whose remedy is known says the remedy.
export function runFailureText(err: Failure, { resumable = false }: { resumable?: boolean } = {}) {
  // A turn that could not be set up (its folder could not be prepared) already is the sentence.
  if (err instanceof TurnSetupFailure) return `⚠️ ${err.message}`;
  const sentence = plainFailureText(err?.message, 400) || "the run failed";
  const advice = resumable
    ? "\n_The session survived — send `continue` to pick up where it left off._"
    : `${engineSwitchHint(err)}${modelRemedyHint(err)}`;
  return `⚠️ Something went wrong running that. (${sentence})${advice}`;
}

export function slackReplySurface(turn: SlackTurn, lane: SlackLane): TurnSurface<PreparedSlackRun, SlackRunResult, undefined> {
  const { client, event, entry, threadKey, replyTs, threadOpts, compactPassthrough } = turn;
  const { botUserId = "", teamId = "", bypassMention = false, activeViewContext = null } = turn.options;
  const { handle, markTerminal } = lane;
  return {
    client,
    // Started in prepareRun, once the turn owns the thread.
    progress: { stop: () => lane.status?.stop() },
    // Every end the lifecycle reaches is terminal for the durable row: a delivered answer, a
    // reported error, a steer, an explicit stop, a held message or a waiting card must never be
    // replayed by boot recovery.
    record: { settle: () => markTerminal() },
    // Cold Claude and Codex runs steer by terminating the current child process: that abort is
    // an intentional handoff to the already-accepted successor, not a user-visible failure.
    interruption: () => handle.steered && handle.controller.signal.aborted ? "steered" : handle.aborted ? "stopped" : null,
    // A steer needs no words, and the stop handler already replied. Stay quiet.
    interrupted() { return undefined; },
    // The final process sweep interrupted this turn. Its active_runs row stays so the next boot
    // replays it instead of surfacing a transient shutdown error.
    forcedExit() { return undefined; },
    // The run refused the turn in words (gateway/turn-refusal.ts). Slack re-checks a question
    // form's requester itself before the run and answers there (prepareRun), so nothing raises
    // one here today; a refusal that does is said once in the thread like that one.
    async refused(refusal) {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, text: refusal.message }).catch(() => {});
    },
    // The membership gate closed between intake and the run (a reconnect in between).
    // Nothing ran; the message is held and replayed as a fresh turn once it is settled.
    hold: (err) => holdMessage(err, event, client, turn.options).catch(() => false),
    failed(err) {
      console.error(`[slack] run failed in ${entry.slug}:`, (err as Failure)?.message);
      recordSlackThreadOutcome(event.channel, replyTs || threadKey, { error: true });
    },
    // Settings → engineFallbackMode = "ask", or both harnesses failed: the shared choice card
    // (platforms/harness-switch-choice.ts) instead of the bare error line. Its record keeps the
    // original event as the replay a click hands back to this pipeline.
    askHarnessSwitch: (ask) => offerHarnessSwitch({
      platform: "slack", message: { conversationId: event.channel, userId: event.user }, sessionKey: event.thread_ts || event.ts, ask,
      replay: { event, options: { botUserId, teamId, bypassMention, activeViewContext } },
      notice: ({ choiceId }) => client.chat.postMessage({ channel: event.channel, ...threadOpts, ...renderUiBlocks(harnessSwitchCard(choiceId, ask)) }),
    }),
    // Process-death errors (stall watchdog, crashed warm session) leave the thread's session
    // intact — work already streamed is on disk and the next message resumes it. Say so.
    // A failure ends the turn like an answer does, so it carries the same reply menu.
    reportFailure: (err) => postNoticeWithMenu(client, {
      channel: event.channel,
      threadKey,
      text: runFailureText(err as Failure, { resumable: Boolean(runDeathRecovery(err as Parameters<typeof runDeathRecovery>[0])) }),
      authorId: event.user,
    }),
    end() { return undefined; },
    // A stopped or steered turn is never resumed, and a `/compact` passthrough is not a turn
    // to continue. The notice is an ordinary message in the thread.
    resume: {
      eligible: () => !handle.aborted && !compactPassthrough,
      async notice(text, err, mode) {
        console.warn(`[slack] run died in ${entry.slug} (${(err as Failure)?.message}) — auto-${mode === "continue" ? "resuming" : "retrying"}`);
        await client.chat.postMessage({ channel: event.channel, ...threadOpts, text });
      },
    },
    answer: (result, prepared, bankUsage) => answerSlackTurn(turn, result, prepared, lane, bankUsage),
  };
}

export async function answerSlackTurn(
  turn: SlackTurn, result: SlackRunResult, { promptForClaude, savedMemory }: PreparedSlackRun, lane: SlackLane, bankUsage: TurnUsageBank<SlackRunResult>,
): Promise<TurnDelivery<undefined> | Handled<undefined>> {
  const { client, event, entry, meta, threadKey, replyTs, threadClean, codeChannel } = turn;
  const { botUserId = "" } = turn.options;
  const { handle, dir, markTerminal } = lane;
  // Started in prepareRun, which every turn that reaches its answer has passed.
  const status = lane.status as SlackProgress;
  if (handle.steered && (result.interrupted || isEmptyResult(result))) {
    await bankUsage(result);
    markTerminal();
    await status.stop();
    return handledMessage();
  }
  // An empty result that is not a steered turn's leftover is a failed run, on every chat
  // system: the shared lifecycle reports it (gateway/turn-lifecycle.ts, refuseEmptyResult).
  const footer = footerText(result);
  return {
    saved: slackAnswer({ access: turn.options.questionSubmissionId ? "question" : undefined, channelId: event.channel, threadKey: replyTs || "", sessionKey: threadKey,
      authorId: event.user, slug: entry.slug, isDM: meta.isDM, identity: slackDeliveryIdentity(turn.options.teamId || event.team, botUserId), preview: status.answerPreviewStarted, text: result.content || "", footer }),
    requestId: lane.runId,
    options: { signal: handle.controller.signal, cancelled: () => handle.aborted },
    handle,
    cancelled: () => handle.aborted,
    async closeProgress() {
      if (handle.aborted || !status.ownsFinal) await status.stop();
    },
    async send() {
      if (status.ownsFinal) await status.finalize(result);
      else {
        const md = resolveMentions(mdToMrkdwn(result.content || ""), dir).trim() || "_(no output)_";
        await postReply(client, event.channel, replyTs, md, footer,
          replyFooterButtons(result, { channel: event.channel, threadTs: replyTs, authorId: event.user }),
          { answerBlocks: answerImageBlocks(result.content || "") });
      }
    },
    undelivered() { return undefined; },
    async delivered() {
      if (!status.ownsFinal) await shareImages({
        markdown: result.content || "", cwd: result.cwd, channel: event.channel, threadTs: replyTs,
      }).catch(() => {});
      recordSlackThreadOutcome(event.channel, replyTs || threadKey, { error: Boolean(runAdmissionRefusalKind(result) || result.engineError) });
      // A code channel's Code tab shows the task branch's current diff after every turn.
      if (codeChannel) void refreshCodeChannelDiff(meta).catch(() => {});
    },
    result() { return undefined; },
    // The bot's own post is dropped by Bolt's ignoreSelf before the passive observer sees it,
    // so "the AI spoke last" is recorded for the follow-up digest here, at delivery.
    followUp() {
      if (replyTs) recordGatewayReply({ channelId: event.channel, slug: entry.slug, channelName: entry.name, threadTs: replyTs, botUserId, isDM: Boolean(meta.isDM) || entry.type === "mpim" || entry.type === "im" });
    },
    memoryReview: () => ({
      meta,
      threadClean,
      codeChannel,
      replyThreadKey: replyTs || "",
      userText: promptForClaude,
      savedInTurn: savedMemory(),
      fetchTranscript: () => fetchThreadContext(client, { channelId: event.channel, threadTs: replyTs || threadKey, currentTs: Number.MAX_SAFE_INTEGER, botUserId, raw: true }),
    }),
    armLoop: (wakeup, privateAccess) => applyLoopWakeup({
      privateAccess,
      client,
      channelId: event.channel,
      slug: entry.slug,
      threadTs: threadKey,
      authorId: event.user,
      wakeup,
    }),
  };
}
