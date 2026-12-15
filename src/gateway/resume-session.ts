// One answer to "how does THIS thread's session get reopened in a terminal?", shared by every
// chat system's resume controls: Slack's /menu card Resume button and Channel Settings →
// Diagnostics page, the Teams and Google Chat settings card, and a typed `/resume`. Each used to
// resolve it itself, and a second copy is how they drift over which engine minted the session or
// whether the command has to exec into the channel's container.
//
// The session is read at DISPLAY time (never carried in a button value), so a stale card can
// neither resurrect a cleared session nor point at another thread. `cleanMode` is applied from
// the thread's own flag because a clean thread runs in a different folder, and the resume command
// has to name the folder the session was actually minted in.
import { buildResumeCommand, resumeCommandReply, unsavedSessionReply } from "./resume-command.ts";
import { probeSession as probeSessionJs } from "./session-adopt.js";
import { getSession, getSessionEngine, getSessionRuntime } from "./sessions.js";
import { effectiveWorkDir } from "./folders.js";
import { getThreadClean, resolveThreadEngine } from "./thread-engine.js";
import { audienceForTurn } from "./session-audience.ts";
import type { SessionAudience } from "../runtimes/container/audience.ts";
import { resolveRuntime } from "../runtimes/resolve.js";

type Meta = Record<string, unknown>;
type Entry = { slug?: string } & Record<string, unknown>;
/**
 * `native` is how hard the stored id is checked against the harness's own session store before it
 * is offered (session-adopt.js probeSession): "full" may start the channel's container to look
 * inside it (a typed `/resume`, which a person waits on like an adoption); "cheap" reads only what
 * the daemon can read without starting anything (the menu, settings cards and modals, which answer
 * inside a click's deadline); "none" offers the stored id unchecked. Whatever the lookup cannot
 * see answers "unknown", and "unknown" offers the id exactly as before.
 */
export type NativeCheck = "full" | "cheap" | "none";
export type ResumeSessionInput = { entry?: Entry | null; meta?: Meta | null; isAdminAuthor?: boolean; native?: NativeCheck };
export type ResumeSession = {
  inThread: boolean; sessionId: string; engine: string; workDir: string;
  command: string; shellCommand: string; hostCommand: string; runtimeScope: string;
  /** The thread holds a session id whose native session was looked for everywhere and is not there. */
  unsaved?: boolean;
};
type ProbeOptions = { target: unknown; meta: Meta; allowStart: boolean; log: (line: string) => void };
const probeSession = probeSessionJs as unknown as (engine: string, sessionId: string, options: ProbeOptions) => Promise<"found" | "missing" | "unknown">;

// Where the lookup resolves the conversation's runtime. Tests point it at a fake backend, the way
// run.ts's setRuntimeResolver does for a turn; production reads the real resolver.
type Target = Parameters<typeof buildResumeCommand>[3];
type RuntimeResolver = (slug: string, meta: Meta, options: { isAdminAuthor: boolean; audience?: SessionAudience }) => Target;
let runtimeResolver: RuntimeResolver = resolveRuntime as unknown as RuntimeResolver;
export function setResumeRuntimeResolver(resolver: RuntimeResolver | null = null): void {
  runtimeResolver = typeof resolver === "function" ? resolver : resolveRuntime as unknown as RuntimeResolver;
}

// Is the stored id a session the harness really has? Only a sure "missing" changes the answer: a
// lookup that fails for any reason keeps the id on offer, because hiding a real session is worse
// than offering one that turns out to be empty. WHERE it looks follows the row's own runtime
// stamp: a container-stamped session in the lane's container (and, for the admin lane, the
// daemon's own stores, which a session carried from the host still sits in); a host-stamped one
// (a `/sudo` thread) in the daemon's own stores only. A row with no stamp predates the stamp and
// is not judged, nor is a container session when the conversation no longer resolves to one.
type Stamp = { backend?: unknown } | null;
function probeTarget(stamp: Stamp, target: unknown, meta: Meta): unknown {
  if (!stamp) return null;
  if (stamp.backend === "host") return { meta };
  return (target as { container?: unknown } | null)?.container ? target : null;
}
async function nativeSessionMissing(engine: string, sessionId: string, target: unknown, meta: Meta, native: NativeCheck): Promise<boolean> {
  if (native === "none" || !target) return false;
  try {
    return await probeSession(engine, sessionId, { target, meta, allowStart: native === "full", log: console.log }) === "missing";
  } catch {
    return false;
  }
}

// Returns { inThread, sessionId, engine, workDir, command, shellCommand, hostCommand, runtimeScope }.
// `command` is "" whenever there is nothing to resume — outside a thread, or in a thread that has
// not run a turn yet. `shellCommand` is the engine's own `cd "<folder>" && <engine> --resume <id>`
// line, which is what a shell ALREADY inside the channel's container runs (an SSH session or VS
// Code attached to it); `hostCommand` is the backend's wrapped form (`npm run attach -- … -- <engine
// command>` in the gateway's checkout)
// for a terminal on the gateway machine, and "" when the two are the same (a host runtime).
// `command` stays the form the gateway recommends by default — the wrapped one where it exists —
// because /menu, `/resume`, the Teams settings card and the web UI all print exactly that.
const NOTHING = Object.freeze({ sessionId: "", engine: "", workDir: "", command: "", shellCommand: "", hostCommand: "", runtimeScope: "" });

export async function resolveResumeSession({ entry, meta, isAdminAuthor = false, native = "cheap" }: ResumeSessionInput, threadTs = ""): Promise<ResumeSession> {
  const inThread = Boolean(threadTs);
  const slug = entry?.slug || "";
  if (!inThread || !slug) return { inThread, ...NOTHING };
  // A conversation that has no stored metadata yet still has a default work folder; every reader
  // below treats a missing record as "nothing configured" rather than throwing on it.
  const base = meta || {};
  const channelMeta = await getThreadClean(slug, threadTs) ? { ...base, cleanMode: true } : base;
  const sessionId: string = (await getSession(slug, threadTs)) || "";
  if (!sessionId) return { inThread, ...NOTHING };
  // The engine that MINTED the session wins over the thread's resolved default: a session id is
  // engine-specific, so a Claude session must never be printed as a `codex exec resume` line.
  const engine: string = (await getSessionEngine(slug, threadTs)) || await resolveThreadEngine(slug, threadTs, channelMeta);
  const workDir: string = effectiveWorkDir(slug, channelMeta);
  // WHERE the channel runs decides the shape of the command: a session minted inside the
  // channel's container cannot be reopened by a bare CLI on the host. A resolve failure falls
  // back to the host form rather than leaving the user with no command at all.
  const stamp = await getSessionRuntime(slug, threadTs);
  const adminSession = stamp?.scope !== "project";
  const runtimeScope = adminSession ? "admin" : "project";
  if (adminSession && !isAdminAuthor) return { inThread, ...NOTHING, sessionId, engine, workDir, runtimeScope };
  let target: Target = null;
  const audience = String(stamp?.container || "").startsWith("cga3-") ? audienceForTurn({ isDM: false, sudo: false, ownerId: "" }) : undefined;
  try {
    target = runtimeResolver(slug, channelMeta, { isAdminAuthor: adminSession, ...(audience ? { audience } : {}) });
  } catch {
    if (audience) return { inThread, ...NOTHING };
  }
  if (audience && (target?.container as { name?: string })?.name !== stamp?.container) return { inThread, ...NOTHING };
  // A session id saved for a request that stopped before the harness wrote anything names no
  // session: say so instead of offering a command the harness will refuse.
  if (await nativeSessionMissing(engine, sessionId, probeTarget(stamp, target, channelMeta), channelMeta, native)) {
    return { inThread, ...NOTHING, engine, workDir, runtimeScope, unsaved: true };
  }
  const shellCommand = buildResumeCommand(workDir, sessionId, engine, null);
  const command = buildResumeCommand(workDir, sessionId, engine, target);
  return { inThread, sessionId, engine, workDir, command, shellCommand, hostCommand: command !== shellCommand ? command : "", runtimeScope };
}

// What a bare `/resume` typed in a thread answers. It reads the SAME resolution as /menu's Resume
// button and Settings → Diagnostics, so a `/clean` thread prints the clean workspace its session was
// minted in instead of the channel's normal folder (the two used to disagree for one session id).
export const RESUME_ACCESS_REFUSAL = "Run a new turn under your own access level before resuming this thread.";
export async function resumeReplyForThread({ entry, meta, isAdminAuthor = false, native = "full" }: ResumeSessionInput, threadTs = ""): Promise<string> {
  const resume = await resolveResumeSession({ entry, meta, isAdminAuthor, native }, threadTs);
  if (resume.unsaved) return unsavedSessionReply(resume.engine);
  if (resume.sessionId && !resume.command && resume.runtimeScope === "admin" && !isAdminAuthor) return RESUME_ACCESS_REFUSAL;
  return resumeCommandReply(resume.command, resume.sessionId, resume.engine);
}
