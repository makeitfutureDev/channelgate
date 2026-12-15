// The commands that change which engine session a thread continues, declared in the command
// registry (commands.ts) and the same on every chat system: `/resume [command or session id]` and
// `/clean [off|message]`.
// They moved here from Slack's message pipeline (src/slack/turn/in-thread-commands.ts), so the
// rules, the refusals and the result are one: who may adopt a session (any participant; the
// author's own access level decides which stores are searched, through the runtime target), the
// cwd-is-this-conversation rule (session-adopt.js), a thread that is working, a `/clean` thread,
// and a harness the conversation does not approve (the settings layer refuses the pin). The
// answers are data: each chat surface words them (src/slack/command-replies.ts,
// src/platforms/command-replies.ts).
import { abortPooled } from "../engines/session-pool.js";
import { resolveRuntime as resolveRuntimeJs } from "../runtimes/resolve.js";
import { logEvent } from "../util/logger.js";
import type { CommandContext, CommandEmit, CommandIntake, SessionLane } from "./commands.ts";
import { effectiveMeta as effectiveMetaJs } from "./effective-meta.js";
import { effectiveWorkDir as effectiveWorkDirJs } from "./folders.js";
import { audienceForTurn } from "./session-audience.ts";
import type { SessionAudience } from "../runtimes/container/audience.ts";
import { resumeReplyForThread } from "./resume-session.ts";
import { admittedByIntake, changeRuntime, resolvedChanges } from "./runtime-pick.ts";
import { planSessionAdoption as planSessionAdoptionJs } from "./session-adopt.js";
import { forgetSessionContext } from "./session-context.ts";
import { sessionRuntimeStamp as sessionRuntimeStampJs } from "./session-runtime.js";
import { clearSession, getSession, saveSession } from "./sessions.js";
import type { DoorContext } from "./settings/types.ts";
import { forgetStoppedTurn } from "./stopped-turn-context.ts";
import { getThreadClean, getThreadEngine, getThreadLicensePool, getThreadSudo, resolveThreadEngine, setThreadClean } from "./thread-engine.js";

type Meta = Record<string, unknown>;
type AdoptionPlan = { ok: true; sessionId: string; engine: string; cwd: string; replacing: boolean; message: string; current?: boolean } | { ok: false; message: string };
// The parts of JavaScript modules these commands use. The types TypeScript infers from their
// destructuring defaults are narrower than what they accept.
const effectiveMeta = effectiveMetaJs as unknown as (meta: unknown) => Meta;
const effectiveWorkDir = effectiveWorkDirJs as unknown as (slug: string, meta: Meta) => string;
const resolveRuntime = resolveRuntimeJs as unknown as (slug: string, meta: Meta, options: { isAdminAuthor: boolean; audience?: SessionAudience }) => unknown;
const sessionRuntimeStamp = sessionRuntimeStampJs as unknown as (target: unknown, engine: string) => string;
const planSessionAdoption = planSessionAdoptionJs as unknown as (request: {
  arg: string; slug: string; threadKey: string; workDir: string; threadEngine: string; currentSessionId: string; target: unknown; meta: Meta; log: (line: string) => void;
}) => Promise<AdoptionPlan>;

// The audit row's label for where a pin came from (settings/audit.ts): Slack's keeps the name it
// had while `/resume` was Slack's own door.
const RESUME_SOURCE: Record<CommandIntake, string> = { "slack-pipeline": "slack-resume", "platform-ingest": "chat-resume" };

/** The settings layer's door for the pin `/resume` stores: the message's author, admitted by the intake. */
export function resumeDoor(context: Pick<CommandContext, "intake" | "actor" | "admission">): DoorContext {
  return {
    door: "command", source: RESUME_SOURCE[context.intake], surface: "shared",
    actor: { accountId: context.actor, principal: "person", trusted: true },
    admission: context.admission ?? admittedByIntake,
  };
}

/**
 * Bare `/resume` prints the copyable terminal command for THIS session (the one resolution /menu's
 * Resume button and Settings → Diagnostics read). `/resume <command or id>` runs the same trip in
 * reverse: it adopts an existing local session — one started in a terminal, or left behind by a
 * cleared thread — into this session. The engine is the session's own (pin → session-born →
 * conversation → gateway default), so the printed command resumes with the harness that minted it.
 */
export async function runResumeCommand(context: CommandContext, lane: SessionLane | null, arg: string, emit: CommandEmit): Promise<void> {
  const { slug, sessionKey, meta, isAdmin } = context;
  if (!arg) {
    // It applies the session's `/clean` flag, so a clean session's command names the clean workspace.
    // The stored id is checked against the harness's own store first (a request stopped during
    // startup saves an id the harness never wrote). Not while a turn of this session is running:
    // its transcript may simply not be written yet, so the id is offered as it always was.
    const native = lane && lane.work().active.length > 0 ? "none" : "full";
    await emit({ kind: "said", text: await resumeReplyForThread({ entry: { slug }, meta, isAdminAuthor: isAdmin, native }, sessionKey) });
    return;
  }
  // Repointing the session mid-run would leave the running turn writing to the session it was
  // started on while the next message resumes a different one. Microsoft Teams and Google Chat
  // answer `/resume` at once, past the session's queue, so the lane is read and HELD with no await
  // in between, and held until the pin and the session are both written: a request that arrives
  // meanwhile is asked to send it again (the lane's clearing answer) instead of starting between the pin and the
  // session (which would leave the thread pinned to a harness whose session it never got). A lane
  // that cannot hold (Slack's) is serialized by its own queue.
  if (lane && (lane.work().active.length > 0 || lane.isClearing() || !lane.beginClear())) { await emit({ kind: "resume-working" }); return; }
  try {
    await adoptSession(context, arg, emit);
  } finally {
    lane?.endClear();
  }
}

async function adoptSession(context: CommandContext, arg: string, emit: CommandEmit): Promise<void> {
  const { slug, sessionKey, meta, isAdmin, channelId, actor } = context;
  // A clean session was BUILT bare (no MCP schemas, no skills, no replay). Adopting a normally
  // provisioned session into it would resume a conversation that has tools this session is
  // defined not to have — the same boundary `/clean` rotates the session across.
  if (await getThreadClean(slug, sessionKey)) { await emit({ kind: "resume-clean-session" }); return; }
  const workDir = effectiveWorkDir(slug, meta);
  const sessionId = String((await (getSession(slug, sessionKey) as Promise<string>).catch(() => "")) || "");
  const threadEngine = await resolveThreadEngine(slug, sessionKey, meta) as string;
  // WHERE the conversation runs decides where a pasted id is looked for: a session minted inside
  // the channel's container is not in the daemon's engine dirs, and the author's access level
  // decides whether the daemon's own stores are searched at all (session-adopt.js storesFor). A
  // failure to resolve the target cannot be used to search the operator's store.
  let runtimeTarget: unknown = null;
  const audience = audienceForTurn({ isDM: meta.isDM === true, sudo: Boolean(await getThreadSudo(slug, sessionKey)), ownerId: actor });
  try { runtimeTarget = resolveRuntime(slug, meta, { isAdminAuthor: isAdmin, ...(audience ? { audience } : {}) }); }
  catch { await emit({ kind: "said", text: "The session's runtime could not be opened. Try again when it is available." }); return; }
  const plan = await planSessionAdoption({ arg, slug, threadKey: sessionKey, workDir, threadEngine, currentSessionId: sessionId, target: runtimeTarget, meta, log: console.log });
  if (!plan.ok) { await emit({ kind: "said", text: plan.message }); return; }
  if (plan.current) {
    // The thread already holds this session. A warm process keeps the session as it was when the
    // process last read it, so turns written to the same session elsewhere since (a terminal on
    // the gateway machine) would stay invisible to it: it goes, and the next message resumes the
    // session from its saved history. The pin and the stored session stay as they are.
    const retired = abortPooled(`${slug}::${sessionKey}`);
    forgetSessionContext(channelId, sessionKey);
    await logEvent("session_reloaded", { channel: channelId, author: actor, slug, engine: plan.engine, session: plan.sessionId, warm: retired });
    await emit({ kind: "said", text: plan.message });
    return;
  }
  // Pin the session to the license whose directory holds the id — otherwise the next turn's
  // engine resolution could hand a Claude session to Codex (or back), or to a license that keeps
  // its transcripts elsewhere, and the run would drop it or start over. A session already pinned
  // to that license keeps the further licenses it may move to; any other pin's pool belonged to
  // that pin and goes. A model or effort left over from the other harness goes too: the settings
  // layer's rule. The pin is stored before the session is repointed, so a pin the layer refuses
  // (a harness the conversation does not approve) leaves the session as it was.
  try {
    const licensePool = (await getThreadEngine(slug, sessionKey)) === plan.engine ? await getThreadLicensePool(slug, sessionKey) : "";
    await changeRuntime({ scope: "thread", target: { channelId, slug, sessionKey, meta: effectiveMeta(meta) },
      changes: resolvedChanges({ selection: { engine: plan.engine, licensePool } }) }, resumeDoor(context));
  } catch (error) {
    if ((error as { code?: string })?.code !== "setting_refused") throw error;
    await emit({ kind: "said", text: (error as Error).message });
    return;
  }
  await saveSession(slug, sessionKey, plan.sessionId, plan.engine, undefined, sessionRuntimeStamp(runtimeTarget, plan.engine));
  // A warm process still bound to the OLD session id goes, and so do the stopped-turn and context
  // remnants of the conversation being replaced.
  abortPooled(`${slug}::${sessionKey}`);
  forgetStoppedTurn(slug, sessionKey);
  forgetSessionContext(channelId, sessionKey);
  await logEvent("session_adopted", { channel: channelId, author: actor, slug, engine: plan.engine, session: plan.sessionId, replaced: plan.replacing });
  await emit({ kind: "said", text: plan.message });
}

/**
 * `/clean` as the first word of a message, with what follows it, or null. Punctuation between the
 * word and the message is the person's, not the request's (`/clean: summarize this`).
 */
export function cleanArgument(text: string): string | null {
  const match = /^\/clean\b[\s:,.;–—-]*([\s\S]*)$/i.exec(String(text ?? "").trim());
  return match ? match[1].trim() : null;
}

/**
 * `/clean <message>` runs THIS session super clean: bare folder, an empty strict MCP config (no
 * gateway, Composio or skills schemas), no skills, no provenance line, no thread replay: just the
 * harness's own baseline and the message (run-stages/settings.ts reads the flag). It is sticky for
 * the session, because the session is built on the bare context and its resumed turns must stay
 * bare; `/clean off` reverts, and the NEXT message starts a re-provisioned turn in the same
 * session. "pass": the rest of the message (or its files) is the request to run now.
 */
export async function runCleanCommand(context: CommandContext, arg: string, emit: CommandEmit): Promise<void | "pass"> {
  const { slug, sessionKey, channelId } = context;
  // Crossing the clean boundary in EITHER direction rotates the session. The old session was
  // built on the other side's context (bare or fully provisioned): resuming it would bleed that
  // context across the boundary a clean session exists to enforce. The clearSession tombstone
  // also suppresses the thread's replay, and forgetting the stopped turn its stopped-request
  // context, so the next message truly starts fresh; a warm process still bound to the old
  // session id goes.
  const rotateAcrossCleanBoundary = async (targetClean: boolean) => {
    if (targetClean === Boolean(await getThreadClean(slug, sessionKey))) return;
    await clearSession(slug, sessionKey);
    forgetStoppedTurn(slug, sessionKey);
    abortPooled(`${slug}::${sessionKey}`);
    forgetSessionContext(channelId, sessionKey);
  };
  if (/^off$/i.test(arg)) {
    await rotateAcrossCleanBoundary(false);
    await setThreadClean(slug, sessionKey, false);
    await emit({ kind: "clean-off" });
    return;
  }
  await rotateAcrossCleanBoundary(true);
  await setThreadClean(slug, sessionKey, true);
  if (!arg && !context.withAttachments) { await emit({ kind: "clean-on" }); return; }
  return "pass";
}
