// The Slack turn's typed in-thread commands: `stop` / `cancel` / `stop active`, the `pending`
// words, the personal commands (/home, /dashboard, /call, /my), the commands declared once in the
// registry (src/gateway/commands.ts, worded by src/slack/command-replies.ts), /compact on a
// harness that compacts natively, Slack's own commands (/fork, /menu, /delete, /files, /resume,
// /pending, /followups, /engine, /update) and the /next queue alias. Moved out of
// slackMessages.admitted in src/slack/message-pipeline.js, which still decides /sudo before it
// and the shortcuts, directives and /clean after it.
//
// The registry stays the decision point for the commands it serves: this module only reads
// Slack's text (the characters typed, not Slack's entities) and hands over the thread's lane.
// What it must keep: what each command answers and where (a thread reply, a private one, a card),
// the recognition order (`stop` before the registry, /next before any directive), and that a
// command is answered at once, never queued behind the work it asks about.
import { COMMANDS } from "../../gateway/commands.ts";
import { SHARED_PERSONAL_COMMAND } from "../../gateway/personal-commands.ts";
import { privateReplyFor } from "../../platforms/private-reply.ts";
import { asConnector } from "../../platforms/notify.js";
import { getUser } from "../../config/store.js";
import { engineSupports, engineLabel, modelBelongsToEngine, effortBelongsToModel, effortsForModel } from "../../engines/registry.js";
import { channelEngineRefusal } from "../../gateway/channel-engines.js";
import { effectiveWorkDir } from "../../gateway/folders.js";
import { postModelWizard } from "../model-wizard.js";
import { getSession, clearSession, getSessionEngine, getSessionRuntime, saveSession } from "../../gateway/sessions.js";
import { planSessionAdoption } from "../../gateway/session-adopt.js";
import { sessionRuntimeStamp } from "../../gateway/session-runtime.js";
import { resolveRuntime } from "../../runtimes/resolve.js";
import { getThreadEngine, getThreadLicensePool, resolveThreadEngine, getThreadClean, getThreadSudo } from "../../gateway/thread-engine.js";
import { slackRuntimeDoor, storeSlackRuntime } from "../runtime-door.ts";
import { abortPooled } from "../../engines/session-pool.js";
import { logEvent } from "../../util/logger.js";
import { forgetSessionContext } from "../../gateway/session-context.ts";
import { slackCommandReplyText, typedText } from "../command-replies.ts";
import { recordActiveRun, clearActiveRun, shouldClearActiveRun } from "../../gateway/active-runs.js";
import { isStopActiveCommand } from "../../platforms/stop-active-command.ts";
import { stopActiveTurn } from "../../gateway/stop-active-turn.ts";
import { forgetStoppedTurn as clearStoppedTurn } from "../../gateway/stopped-turn-context.ts";
import { formatUpdateResult as formatUpdateResultJs, startUpdate as startUpdateJs } from "../../gateway/updater.js";
import { isForceStopping } from "../../gateway/shutdown.js";
import { buildPendingReportForUser } from "../../gateway/followups.js";
import { getSlackAdminUserToken, getModelShortcuts as getModelShortcutsJs, isEngineEnabled } from "../../config/settings.js";
import { parseModelShortcut } from "../../config/model-shortcuts.js";
import { assertEngineSelectable as assertEngineSelectableJs } from "../../engines/selection.js";
import { resolveForkSettings } from "../../gateway/fork-settings.ts";
import { turnReceipt } from "../../gateway/thread-turn-owner.ts";
import { buildMenuCard } from "../menu.js";
import { isPendingCommand, isStopCommand, parseNextCommand, parseSlashCommand, typedCommandArg } from "../message-normalize.js";
import { runQueue } from "../message-lifecycle.js";
import { resumeReplyForThread } from "../../gateway/resume-session.ts";
import { pendingForkThreads, pendingForkSources } from "../fork-state.js";
import { createForkThread as createForkThreadJs, forkPermalink } from "../fork-thread.js";
import { fetchThreadContext, forkHistoryPreamble, resolveUserName, type SlackHistoryClient } from "./thread-context.ts";

type SlackMessage = { channel: string; thread_ts?: string; text?: string; [key: string]: unknown };
/** The Slack Web API calls the commands make (the pipeline's Bolt client). */
export type SlackCommandClient = SlackHistoryClient & {
  chat: { postMessage: (message: SlackMessage) => Promise<unknown>; getPermalink: (args: { channel: string; message_ts: string }) => Promise<{ permalink?: string }> };
};
type SlackEvent = { type?: string; channel: string; channel_type?: string; user: string; ts: string; thread_ts?: string; text?: string; files?: unknown[]; [key: string]: unknown };
// The pipeline functions a command reaches back into: they stay in message-pipeline.js, which
// other Slack modules import them from, so the pipeline hands them over instead of a cycle.
type ProcessMessageEvent = (event: SlackEvent, client: SlackCommandClient, options: Record<string, unknown>) => Promise<unknown>;
export type InThreadCommandPipeline = {
  processMessageEvent: ProcessMessageEvent;
  stopRunsInChannel: (client: SlackCommandClient, channelId: string, slug: string, byUser: string, threadKey?: string | null) => Promise<number>;
  deleteThreadMessages: (client: SlackCommandClient, args: { channelId: string; threadTs: string; botUserId: string; userToken?: string }) => Promise<{ parentDeleted?: boolean; deleted?: number; left?: number }>;
  threadLane: (client: SlackCommandClient, args: { channelId: string; slug: string; threadKey: string; actor: string }) => unknown;
};
// The parts of JavaScript modules this stage uses. The types TypeScript infers from their
// destructuring defaults are narrower than what they accept.
type UpdateStart = { ok: boolean; conflict?: boolean; transaction?: { id?: string; phase?: string } | null };
const startUpdate = startUpdateJs as unknown as (request: { source: string; context: { channelId: string; threadTs: string; userId: string } }) => UpdateStart;
const formatUpdateResult = formatUpdateResultJs as unknown as (transaction: unknown) => string;
const getModelShortcuts = getModelShortcutsJs as unknown as () => Record<string, { engine: string; model: string }>;
const assertEngineSelectable = assertEngineSelectableJs as unknown as (engine: string, options: { channelId?: string; meta?: unknown }) => Promise<void>;
const createForkThread = createForkThreadJs as unknown as (client: unknown, request: Record<string, unknown>) => Promise<{ forkKey: string; requestTs: string }>;
// A queued fork's handle (the run queue's own handle shape plus the durable row's id).
type ForkHandle = { aborted: boolean; controller: AbortController; runId: string; [key: string]: unknown };

/** The fields of a Slack turn (slackMessages.admitted) the commands read. */
export type InThreadCommandTurn = {
  client: SlackCommandClient;
  event: SlackEvent;
  options: { botUserId?: string; teamId?: string; queuedForkHandle?: ForkHandle; [key: string]: unknown };
  entry: { slug: string; [key: string]: unknown };
  meta: Record<string, unknown>;
  threadKey: string;
  replyTs: string;
  threadOpts: Record<string, unknown>;
  isDM: boolean;
  runKey: string;
  files: unknown[];
  authorIsAdmin: boolean;
  /** A fork's first message, re-entering the pipeline: never read as a command. */
  syntheticFork: boolean;
  /** The message carried a /sudo prefix: what follows it is a prompt, never a command. */
  sudo: boolean;
  prompt: string;
  pipeline: InThreadCommandPipeline;
};
/** `handled`: answered, nothing runs. `continue`: the turn goes on with this prompt. */
export type InThreadCommandOutcome = { outcome: "handled" } | { outcome: "continue"; prompt: string; compactPassthrough: boolean };

const HANDLED: InThreadCommandOutcome = { outcome: "handled" };

// A typed command of this thread. Text the registry declines for a name it serves (`/loop 5m
// <task>` asks the harness for its own loop) is an ordinary message, not a command. `typed` is
// what follows the name as typed (spaces and line breaks kept): what the registry reads.
export function threadSlashCommand(text: string): { cmd: string; arg: string; typed: string } | null {
  const command = parseSlashCommand(text);
  if (!command) return null;
  const typed = (typedCommandArg as (text: string) => string)(text);
  return COMMANDS.declines({ name: command.cmd, arg: typed }, "slack-pipeline") ? null : { ...command, typed };
}

export async function handleInThreadCommand(turn: InThreadCommandTurn): Promise<InThreadCommandOutcome> {
  const { client, event, options, entry, meta, threadKey, replyTs, threadOpts, isDM, runKey, files, authorIsAdmin, syntheticFork, sudo, pipeline } = turn;
  const { botUserId = "", teamId = "", queuedForkHandle } = options;
  let { prompt } = turn;
  const post = (message: Omit<SlackMessage, "channel">) => client.chat.postMessage({ channel: event.channel, ...threadOpts, ...message });

  // "stop"/"cancel" interrupts the in-flight run for this thread. Handled here (not via the
  // run path) so it isn't queued behind the very run it's trying to cancel.
  if (!syntheticFork && !sudo && !files.length && isStopActiveCommand(prompt)) {
    const text = stopActiveTurn({ slug: entry.slug, channelId: event.channel, threadKey,
      actor: event.user, admin: authorIsAdmin, eventId: event.ts });
    await post({ text });
    return HANDLED;
  }
  if (!sudo && isStopCommand(prompt) && files.length === 0) {
    const stopped = await pipeline.stopRunsInChannel(client, event.channel, entry.slug, event.user, threadKey);
    if (!stopped) {
      await post({ text: "Nothing is running in this thread right now." });
    }
    return HANDLED;
  }

  // The daemon-side channel status report is the `/status` slash command ONLY (see below). A
  // plain "status" / "what's the status" message is deliberately NOT intercepted here — it flows
  // through to Claude so it summarizes the actual work in this thread, not the channel's job list.

  // "pending" / "my followups" — the on-demand version of the twice-daily follow-up digest:
  // the CALLER's own live list of threads the AI is waiting on them for (same shared formatter
  // + permalinks as the DM digest; friendly note when empty). Cheap daemon-side reply — no run.
  if (!sudo && files.length === 0 && isPendingCommand(prompt)) {
    await post({ text: await buildPendingReportForUser(client, event.user, botUserId) });
    return HANDLED;
  }

  // `/home` — the person's own overview: the conversations they may talk in, their open
  // conversations and a 10-minute Activity sign-in link, from the builder Microsoft Teams and
  // Google Chat use (gateway/chat-home.ts). Answered privately: a normal reply in their DM, an
  // ephemeral one in a channel thread. A refused ephemeral never falls back to the shared
  // thread. App Home is a separate surface and stays as it is.
  // `/dashboard` and `/call` are the typed twins of a reply's Dashboard and Call buttons, from
  // the same builder and under the same rule on every chat system (gateway/dashboard-launch.ts).
  // `/my` stores what follows the setting's name, so the text is read as the characters typed:
  // Slack delivers `&`, `<` and `>` as entities (as for the registry's commands below).
  if (!syntheticFork && !sudo && files.length === 0 && SHARED_PERSONAL_COMMAND.test(prompt)) {
    const { dispatchPersonalCommand } = await import("../../gateway/chat-home.ts");
    const privately = privateReplyFor(asConnector(client), { platform: "slack", isDM, conversationId: event.channel,
      rawConversationId: event.channel, threadKey: replyTs || "", userId: event.user });
    if (await dispatchPersonalCommand({ platform: "slack", actor: event.user, actorName: (await getUser(event.user))?.name || "",
      text: typedText(prompt), connector: client, privately, conversationId: event.channel, threadKey: replyTs || "" },
      (text) => post({ text }))) return HANDLED;
  }

  // In-thread control commands (/clear, /model, /license, /effort, /context, /pending, /help, /compact).
  const parsedCommand = !syntheticFork && !sudo ? threadSlashCommand(prompt) : null;
  // Compaction remains a native history operation even with fresh attachments.
  const sc = files.length === 0 || parsedCommand?.cmd === "compact" ? parsedCommand : null;
  // The commands declared once in the registry (gateway/commands.ts): /help, /clear, /context,
  // /tasks, /loop [status|stop], /harnesses, /model, /license, /effort and the /compact
  // refusal. For a bare /model the registry says "this surface's own picker" and the wizard
  // below is that picker; `/model` with text after it, `/license` and `/effort` are the typed
  // grammar every chat system shares. This path hands over the thread's lane and words the
  // answers (command-replies.ts). The registry reads the argument as the characters a person
  // typed, so Slack's entities for `&`, `<` and `>` are undone on the way in.
  const reply = (t: string) => post({ text: t });
  if (sc && await COMMANDS.dispatch({ name: sc.cmd, arg: typedText(sc.typed) }, { intake: "slack-pipeline", channelId: event.channel, slug: entry.slug,
    sessionKey: threadKey, actor: event.user, isAdmin: authorIsAdmin, meta, nativeRuntimePicker: true,
    lane: pipeline.threadLane(client, { channelId: event.channel, slug: entry.slug, threadKey, actor: event.user }) as never },
  async (described) => {
    if (described.kind === "model-picker") { await postModelWizard(client, { channel: event.channel, threadTs: threadKey, meta }); return; }
    const text = slackCommandReplyText(described);
    if (text) await reply(text);
  })) return HANDLED;
  // /compact is a real command only on engines that declare supports.compact — the registry
  // judges it against the THREAD's effective engine (override → session-born → channel →
  // gateway default), never the gateway default alone, and passes it on only then: a Codex
  // thread under a Claude-default gateway must not receive "/compact" as a raw prompt, and a
  // Claude thread under a Codex default must not have it swallowed.
  // The slash parser is case-insensitive; the CLI and native-command guard require lowercase.
  // Normalize before both durable acceptance and dispatch so recovery sees the same command.
  const compactPassthrough = sc?.cmd === "compact";
  if (compactPassthrough) prompt = "/compact" + (sc.arg ? " " + sc.arg : "");
  if (sc && !compactPassthrough) {
    if (sc.cmd === "fork") {
      const forkShortcut = parseModelShortcut(sc.arg);
      const task = forkShortcut ? forkShortcut.task : sc.arg.trim();
      if (!task) { await reply("Use `/fork [:model-shortcut] <new message>` inside a thread with a Claude or Codex session."); return HANDLED; }
      if (!queuedForkHandle && (runQueue.hasRun(runKey, `${runKey}::${event.ts}`) || turnReceipt(runKey, `${runKey}::${event.ts}`))) return HANDLED;
      if (!queuedForkHandle && runQueue.isActive(runKey)) {
        if (runQueue.count(runKey) >= 21) { await reply("The thread queue is full. The fork was not queued; try again after some work finishes."); return HANDLED; }
        const handle: ForkHandle = { aborted: false, controller: new AbortController(), authorId: event.user,
          runId: `${runKey}::${event.ts}`, origin: "slack_foreground", channelId: event.channel, threadKey: replyTs || event.ts, durable: true };
        recordActiveRun(handle.runId, {
          channelId: event.channel, slug: entry.slug, threadKey, authorId: event.user,
          workspaceId: teamId, isDM, startedAt: Date.now(),
          queuedFork: { event, botUserId, teamId },
        });
        try {
          // Reserve before acknowledging: another message must not overtake this fork.
          const acquired = runQueue.acquire(runKey, handle).then(() => null, (error: Error) => error);
          await reply("⏳ Fork queued — it will start automatically when the preceding work in this thread finishes. Stop cancels queued forks too.");
          const error = await acquired;
          if (error) { await reply(`The fork could not be queued: ${error.message}`); return HANDLED; }
          if (handle.aborted || handle.controller.signal.aborted || isForceStopping()) return HANDLED;
          // Re-enter admission with current permissions, pins and the completed session id.
          await pipeline.processMessageEvent(event, client, { botUserId, teamId, bypassMention: true, queuedForkHandle: handle });
        } finally {
          if (shouldClearActiveRun({ forceStopping: isForceStopping() })) clearActiveRun(handle.runId);
          runQueue.release(runKey, handle);
        }
        return HANDLED;
      }
      if (queuedForkHandle?.aborted || queuedForkHandle?.controller.signal.aborted || isForceStopping()) return HANDLED;
      const forkSnapshotTs = Date.now() / 1000;
      pendingForkSources.add(runKey);
      try {
        if (await getThreadSudo(entry.slug, threadKey)) { await reply("A sudo thread cannot be forked into an ordinary channel thread."); return HANDLED; }
        const sourceId = await getSession(entry.slug, threadKey);
        const sourceEngine = await getSessionEngine(entry.slug, threadKey);
        const sourceRuntime = await getSessionRuntime(entry.slug, threadKey);
        if (!sourceId) { await reply("This thread needs a completed Claude or Codex turn before it can be forked."); return HANDLED; }
        if (!engineSupports(sourceEngine, "nativeFork")) { await reply("This thread's engine does not support session forks."); return HANDLED; }
        if (sourceRuntime?.backend !== "container") { await reply("This session's history is outside the channel container. Run another turn here to carry it into the container before forking."); return HANDLED; }
        const sourceScope = sourceRuntime.scope || "admin";
        if (sourceScope !== (authorIsAdmin ? "admin" : "project")) {
          await reply("Run a new turn under your own access level before forking this thread."); return HANDLED;
        }
        let forkTarget = null;
        if (forkShortcut) {
          const shortcuts = getModelShortcuts();
          forkTarget = Object.hasOwn(shortcuts, forkShortcut.name) ? shortcuts[forkShortcut.name] : null;
          if (!forkTarget) {
            await reply(`Unknown model shortcut \`:${forkShortcut.name}\`. Ask an admin to add it in Settings → Model shortcuts.`); return HANDLED;
          }
          if (!isEngineEnabled(forkTarget.engine) || !modelBelongsToEngine(forkTarget.model, forkTarget.engine)) {
            await reply(`Model shortcut \`:${forkShortcut.name}\` needs an enabled engine and valid model. Update it in Settings.`); return HANDLED;
          }
          if (forkShortcut.effort !== undefined && (!forkShortcut.effort || !effortBelongsToModel(forkShortcut.effort, forkTarget.engine, forkTarget.model))) {
            await reply(`Invalid effort \`:${forkShortcut.effort}\` for \`${forkTarget.model}\`. Choose ${effortsForModel(forkTarget.engine, forkTarget.model).map((value: string) => `\`:${value}\``).join(", ")}.`); return HANDLED;
          }
        }
        const childEngine = forkTarget ? forkTarget.engine : sourceEngine;
        await assertEngineSelectable(childEngine, { channelId: event.channel, meta });
        // Checked before the fork's root message exists: a refused fork must not leave an empty thread.
        const forkRefusal = channelEngineRefusal(meta, childEngine);
        if (forkRefusal) { await reply(forkRefusal); return HANDLED; }
        const nativeFork = childEngine === sourceEngine;
        const settings = await resolveForkSettings({ slug: entry.slug, threadKey, engine: childEngine, meta },
          forkTarget ? { model: forkTarget.model, effort: forkShortcut?.effort || "" } : undefined);
        const sourceClean = settings.clean;
        if (nativeFork) abortPooled(runKey); // settle the source transcript before cloning
        const sourceUrl = await forkPermalink(client, event.channel, threadKey);
        let sourceContext = "";
        if (!nativeFork && !sourceClean) {
          sourceContext = await fetchThreadContext(client, { channelId: event.channel, threadTs: threadKey, currentTs: event.ts, botUserId,
            completedReplyCutoff: queuedForkHandle ? forkSnapshotTs : 0 });
          if (!sourceContext) {
            await reply("I could not read the source thread's messages. Please try the fork again once its Slack history is available."); return HANDLED;
          }
          sourceContext = forkHistoryPreamble({ childEngine, sourceUrl }) + sourceContext;
        }
        // A native fork clones the engine's own session and reads no Slack history up front. It
        // still records WHERE that history is, so run.js can fetch it lazily (same cutoffs) when
        // the engine refuses the fork before running anything — Codex "missing source rollout" —
        // and continue the turn as a fresh session on the copy instead of failing or forgetting.
        const fallbackHistory = nativeFork && !sourceClean
          ? { sourceThreadTs: threadKey, currentTs: event.ts, completedReplyCutoff: queuedForkHandle ? forkSnapshotTs : 0, sourceUrl, childEngine }
          : null;
        const handoffNote = nativeFork ? "" : ` · continuing with ${engineLabel(childEngine)}${sourceClean ? " (clean session; no history replay)" : " from Slack history"}`;
        const creatorName = (await getUser(event.user))?.name || await resolveUserName(client, event.user);
        const forkTitle = `↪️ ${creatorName} Fork: ${task}`.replace(/\s+/g, " ").trim().slice(0, 160);
        if (queuedForkHandle?.aborted || queuedForkHandle?.controller.signal.aborted || isForceStopping()) return HANDLED;
        const { forkKey, requestTs } = await createForkThread(client, {
          channelId: event.channel, slug: entry.slug, sourceThreadTs: threadKey, authorId: event.user, botUserId,
          title: task, activityTitle: forkTitle, sourceUrl, handoffNote, ...settings,
        });
        const pendingKey = `${entry.slug}::${forkKey}`;
        try {
          const forkUrl = await forkPermalink(client, event.channel, forkKey);
          await reply(`↪️ Fork started in <${forkUrl}|a new thread>.`);
          // A fresh engine uses the captured Slack snapshot, so the source may continue now.
          if (!nativeFork) {
            pendingForkSources.delete(runKey);
            if (queuedForkHandle) runQueue.release(runKey, queuedForkHandle);
          }
          if (queuedForkHandle?.aborted || queuedForkHandle?.controller.signal.aborted || isForceStopping()) return HANDLED;
          await pipeline.processMessageEvent({ ...event, ts: requestTs, thread_ts: forkKey, text: task, files: [] }, client, {
            botUserId, teamId, bypassMention: true, syntheticFork: {
              sourceSessionId: nativeFork ? sourceId : "", sourceRunKey: runKey, threadContext: sourceContext, fallbackHistory,
              onAccepted: () => { if (queuedForkHandle) clearActiveRun(queuedForkHandle.runId); },
              onSourceForked: () => { if (queuedForkHandle) runQueue.release(runKey, queuedForkHandle); },
            },
          });
        } finally {
          pendingForkThreads.delete(pendingKey);
        }
      } finally {
        pendingForkSources.delete(runKey);
      }
    } else if (sc.cmd === "menu") {
      await client.chat.postMessage({ channel: event.channel, ...threadOpts, ...buildMenuCard(event.channel, threadKey, event.user) });
    } else if (sc.cmd === "delete") {
      // Wipe THIS thread's messages (deleteThreadMessages is hard-scoped to the triggering
      // event's channel + thread — it can never touch any other conversation). Org-admin only —
      // deletion is irreversible, so approved users and channel managers don't get it.
      if (!authorIsAdmin) {
        await reply("Only admins can use `/delete`.");
        return HANDLED;
      }
      if (!event.thread_ts) {
        await reply("`/delete` works inside a thread — run it as a reply in the thread you want wiped.");
        return HANDLED;
      }
      if (runQueue.isActive(runKey)) {
        await reply("This thread is mid-run — `stop` it first, then `/delete`.");
        return HANDLED;
      }
      let res;
      try {
        res = await pipeline.deleteThreadMessages(client, { channelId: event.channel, threadTs: threadKey, botUserId, userToken: getSlackAdminUserToken() });
      } catch (err) {
        const failure = err as { data?: { error?: string }; message?: string };
        await reply(`Couldn't delete this thread: ${failure?.data?.error || failure.message}`);
        return HANDLED;
      }
      if (res.parentDeleted) {
        // The thread root is gone → the thread is dead; drop its session state like /clear.
        await clearSession(entry.slug, threadKey);
        clearStoppedTurn(entry.slug, threadKey);
        abortPooled(runKey);
        forgetSessionContext(event.channel, threadKey);
      }
      await logEvent("thread_deleted", { channel: event.channel, author: event.user, slug: entry.slug, deleted: res.deleted, left: res.left });
      // Successful deletion is silent: never repopulate the thread or post a summary.
    } else if (sc.cmd === "files") {
      await reply("The /files command has been removed. Use the 📂 button on a reply or the Browse channel files message shortcut.");
    } else if (sc.cmd === "resume") {
      // Bare `/resume` prints the copyable terminal command for THIS thread's session (kept out
      // of reply footers). `/resume <command-or-id>` runs the same trip in reverse: it adopts an
      // existing local session — one started in a terminal, or left behind by a cleared thread —
      // into this thread. The engine is the thread's own (override → session-born → channel →
      // gateway default), so the printed command resumes with the harness that minted the id.
      const workDir = effectiveWorkDir(entry.slug, meta);
      const sessionId = (await getSession(entry.slug, threadKey).catch(() => "")) || "";
      const threadEngine = await resolveThreadEngine(entry.slug, threadKey, meta);
      // WHERE the channel runs decides both halves of `/resume`: which line to print, and where
      // to look for a pasted id. A session minted inside the channel's container cannot be
      // reopened by a bare CLI on the host, and its transcript is not in the daemon's engine dirs
      // either. A resolve failure must not swallow either half — both fall back to the host form.
      let runtimeTarget = null;
      try { runtimeTarget = resolveRuntime(entry.slug, meta, { isAdminAuthor: authorIsAdmin }); } catch { /* fall back to the host form */ }
      if (!sc.arg) {
        // The one shared resolution (/menu Resume, Settings → Diagnostics): it applies the
        // thread's `/clean` flag, so a clean session's command names the clean workspace.
        await reply(await resumeReplyForThread({ entry, meta, isAdminAuthor: authorIsAdmin }, threadKey));
        return HANDLED;
      }
      // Repointing the thread mid-run would leave the running turn writing to the session it
      // was started on while the next message resumes a different one.
      if (runQueue.isActive(runKey)) {
        await reply("This thread is mid-run — `stop` it first, then `/resume`.");
        return HANDLED;
      }
      // A clean thread's session was BUILT bare (no MCP schemas, no skills, no replay). Adopting
      // a normally-provisioned session into it would resume a conversation that has tools this
      // thread is defined not to have — the same boundary `/clean` rotates the session across.
      if (await getThreadClean(entry.slug, threadKey)) {
        await reply("This thread is running `/clean`, so it can only continue a session built the same way. Send `/clean off` first if you want to adopt an existing session here.");
        return HANDLED;
      }
      const plan = await planSessionAdoption({ arg: sc.arg, slug: entry.slug, threadKey, workDir, threadEngine, currentSessionId: sessionId, target: runtimeTarget, meta, log: console.log });
      if (!plan.ok) {
        await reply(plan.message);
        return HANDLED;
      }
      // Pin the thread to the license whose directory holds the id — otherwise the next turn's
      // engine resolution could hand a Claude session to Codex (or back), or to a license that
      // keeps its transcripts elsewhere, and run.js would drop it or start over. Evict any warm process still bound to the OLD session id, and drop the
      // stopped-turn/context remnants of the conversation being replaced.
      // The adopted id names one license. A thread already pinned to it keeps the further
      // licenses it may move to; any other pin's pool belonged to that pin and goes. A
      // model/effort override left over from the other harness is not a valid flag for this
      // one and goes too — same rule the engine-switch path applies (this door's, in the
      // settings layer). The pin is stored before the session is repointed, so a pin the layer
      // refuses leaves the thread on the session it had.
      try {
        await storeSlackRuntime(slackRuntimeDoor("resume", { actor: event.user }), { scope: "thread", channelId: event.channel, slug: entry.slug, threadKey, meta }, {
          selection: { engine: plan.engine, licensePool: (await getThreadEngine(entry.slug, threadKey)) === plan.engine ? await getThreadLicensePool(entry.slug, threadKey) : "" },
        });
      } catch (error) {
        if ((error as { code?: string })?.code !== "setting_refused") throw error;
        await reply((error as Error).message);
        return HANDLED;
      }
      await saveSession(entry.slug, threadKey, plan.sessionId, plan.engine, undefined, sessionRuntimeStamp(runtimeTarget, plan.engine));
      abortPooled(runKey);
      clearStoppedTurn(entry.slug, threadKey);
      forgetSessionContext(event.channel, threadKey);
      await logEvent("session_adopted", { channel: event.channel, author: event.user, slug: entry.slug, engine: plan.engine, session: plan.sessionId, replaced: plan.replacing });
      await reply(plan.message);
    } else if (sc.cmd === "pending" || sc.cmd === "followups") {
      // On-demand version of the twice-daily follow-up digest: the CALLER's own live list of
      // threads the AI is waiting on them for (same formatting, permalinks included).
      await reply(await buildPendingReportForUser(client, event.user, botUserId));
    } else if (sc.cmd === "engine") {
      // Retired — kept among Slack's command names so the text answers with a pointer instead
      // of being sent to the model as a prompt.
      await reply("`/engine` was removed — `/model` now does it all: scope (channel or just this thread) → harness (Claude/Codex) → model → effort.");
    } else if (sc.cmd === "update") {
      if (!authorIsAdmin) {
        await reply("Only admins can update the gateway.");
        return HANDLED;
      }
      const started = startUpdate({
        source: "slack",
        context: { channelId: event.channel, threadTs: threadKey, userId: event.user },
      });
      if (!started.ok) {
        if (started.conflict) {
          await reply(`⏳ An update is already active (${started.transaction?.phase || "starting"}). I’ll report its final result in the thread that started it.`);
        } else {
          await reply(formatUpdateResult(started.transaction));
        }
        return HANDLED;
      }
      await reply(
        `🚀 Update transaction \`${started.transaction?.id}\` started. I’ll run preflight, snapshot, dependency audit/tests, restart, chat connection + isolated engine health checks, and automatic rollback if needed. I’ll report the final result here. Details: \`~/.channelgate/logs/update.log\`.`,
      );
    }
    return HANDLED;
  }

  // /next remains an explicit queue alias, parsed before sticky engine/clean-mode changes.
  {
    const nm = !sudo ? parseNextCommand(prompt) : null;
    if (nm) {
      prompt = nm.task;
      if (!prompt && files.length === 0) {
        await post({ text: "Add the task after `/next` — e.g. `/next summarize the thread once you're done`." });
        return HANDLED;
      }
    }
  }
  return { outcome: "continue", prompt, compactPassthrough };
}
