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
import { buildResumeCommand, resumeCommandReply } from "./resume-command.ts";
import { getSession, getSessionEngine, getSessionRuntime } from "./sessions.js";
import { effectiveWorkDir } from "./folders.js";
import { getThreadClean, resolveThreadEngine } from "./thread-engine.js";
import { resolveRuntime } from "../runtimes/resolve.js";

type Meta = Record<string, unknown>;
type Entry = { slug?: string } & Record<string, unknown>;
export type ResumeSessionInput = { entry?: Entry | null; meta?: Meta | null; isAdminAuthor?: boolean };
export type ResumeSession = {
  inThread: boolean; sessionId: string; engine: string; workDir: string;
  command: string; shellCommand: string; hostCommand: string; runtimeScope: string;
};

// Returns { inThread, sessionId, engine, workDir, command, shellCommand, hostCommand, runtimeScope }.
// `command` is "" whenever there is nothing to resume — outside a thread, or in a thread that has
// not run a turn yet. `shellCommand` is the engine's own `cd "<folder>" && <engine> --resume <id>`
// line, which is what a shell ALREADY inside the channel's container runs (an SSH session or VS
// Code attached to it); `hostCommand` is the backend's wrapped form (`podman exec … <shell line>`)
// for a terminal on the gateway machine, and "" when the two are the same (a host runtime).
// `command` stays the form the gateway recommends by default — the wrapped one where it exists —
// because /menu, `/resume`, the Teams settings card and the web UI all print exactly that.
const NOTHING = Object.freeze({ sessionId: "", engine: "", workDir: "", command: "", shellCommand: "", hostCommand: "", runtimeScope: "" });

export async function resolveResumeSession({ entry, meta, isAdminAuthor = false }: ResumeSessionInput, threadTs = ""): Promise<ResumeSession> {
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
  let target = null;
  try { target = resolveRuntime(slug, channelMeta, { isAdminAuthor: adminSession }); } catch { /* fall back to the host form */ }
  const shellCommand = buildResumeCommand(workDir, sessionId, engine, null);
  const command = buildResumeCommand(workDir, sessionId, engine, target);
  return { inThread, sessionId, engine, workDir, command, shellCommand, hostCommand: command !== shellCommand ? command : "", runtimeScope };
}

// What a bare `/resume` typed in a thread answers. It reads the SAME resolution as /menu's Resume
// button and Settings → Diagnostics, so a `/clean` thread prints the clean workspace its session was
// minted in instead of the channel's normal folder (the two used to disagree for one session id).
export const RESUME_ACCESS_REFUSAL = "Run a new turn under your own access level before resuming this thread.";
export async function resumeReplyForThread({ entry, meta, isAdminAuthor = false }: ResumeSessionInput, threadTs = ""): Promise<string> {
  const resume = await resolveResumeSession({ entry, meta, isAdminAuthor }, threadTs);
  if (resume.sessionId && !resume.command && resume.runtimeScope === "admin" && !isAdminAuthor) return RESUME_ACCESS_REFUSAL;
  return resumeCommandReply(resume.command, resume.sessionId, resume.engine);
}
