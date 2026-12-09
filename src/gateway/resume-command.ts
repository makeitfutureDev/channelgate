// The terminal command that reopens a thread's session, and what a bare `/resume` answers with it.
// One answer for every door that shows it: the chat systems' resume controls (src/gateway/
// resume-session.ts), the HTTP run API and the admin web UI. Moved out of Slack's reply footer
// unchanged; the reply text is Markdown every chat system renders.
import { adapterFor, engineDisplayName, resumeCommandFor, requireAdapter } from "../engines/registry.js";

/** A RuntimeTarget (src/runtimes/contract.js); only `meta.channelId` is read here. */
type Target = { meta?: { channelId?: unknown } } & Record<string, unknown>;
type Adapter = { channelScoped?: boolean; resumeCommand: (sessionId: string, options: { target: Target | null }) => string };
const adapterOf = adapterFor as (engine: string) => Adapter | undefined;
const requireAdapterOf = requireAdapter as (engine: string) => Adapter;
const wrappedResume = resumeCommandFor as (engine: string, sessionId: string, options: { target: Target | null }) => string;
const displayName = engineDisplayName as (engine: string) => string;

// The terminal command that reopens a thread's session locally. It `cd`s into the channel's
// working folder first, because Claude/Codex locate a session by the directory you run them in
// (running it elsewhere gives "No conversation found"). Returns "" without a session/cwd.
// `target` (a RuntimeTarget) is optional and only matters for a runtime whose sessions cannot be
// reopened from a bare shell: resumeCommandFor wraps the engine's own command in the backend's form
// (the operator attach helper, which has the gateway bring the channel's container up and hold its
// relayed logins while the session is open), and the `cd` that a host resume needs is then already
// carried by that command. A host target — or none — returns the engine command verbatim, so this
// stays today's `cd "<folder>" && <cmd>` line, byte for byte.
export function buildResumeCommand(cwd: string | null | undefined, sessionId: string | null | undefined, engine: string, target: Target | null = null): string {
  if (!sessionId || !cwd) return "";
  // A license deleted since this session ran has no command to offer; a footer never throws for it.
  if (!adapterOf(engine)) return "";
  if (requireAdapterOf(engine).channelScoped && !target?.meta?.channelId) return "";
  const base = requireAdapterOf(engine).resumeCommand(sessionId, { target });
  const wrapped = target ? wrappedResume(engine, sessionId, { target }) : base;
  if (wrapped && wrapped !== base) return wrapped;
  return `cd ${JSON.stringify(cwd)} && ${base}`;
}

// What every resume control says when the thread holds a session id the harness never saved: a
// request stopped while its engine was still starting. The next message starts over on its own
// (a missing session is retried as a fresh one that carries the thread's history), so the person
// only needs to know that there is nothing to open yet. One wording for every chat system.
export function unsavedSessionReply(engine: string): string {
  const name = adapterOf(engine) ? displayName(engine) : "the engine";
  return `There is no session to open yet: this thread's last request stopped before ${name} saved its session. ` +
    "Your next message here starts a fresh session that carries the thread's history, and `/resume` then shows the command for it.";
}

// What `/resume` with no argument answers. A license whose credential stays with the gateway has no
// terminal form: its command only prints why, and names no session. The thread's id is then given
// by itself, because `/resume <id>` in another thread of the channel is the one way left to carry
// that conversation somewhere else.
export function resumeCommandReply(cmd: string | null | undefined, sessionId: string | null | undefined, engine: string): string {
  if (!cmd) return "No session in this thread yet — send a message first. To continue an existing session here, use `/resume <command or session id>`.";
  if (!String(cmd).includes(String(sessionId))) {
    return `🔒 This thread's session runs on ${displayName(engine)}, whose credential stays with the gateway, so it cannot be opened in a terminal. ` +
      `Its id is \`${sessionId}\` — to continue it in another thread of this channel, send \`/clear\` here and \`/resume ${sessionId}\` there.`;
  }
  return `💻 Open this thread's session in a terminal on the gateway machine:\n\`\`\`${cmd}\`\`\`\n_Paste that line back as \`/resume <command>\` in this channel to continue the session from a thread._`;
}
