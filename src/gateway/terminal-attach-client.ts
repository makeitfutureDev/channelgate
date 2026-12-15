// The operator's helper for a terminal (or a VS Code window) in a channel container: what
// `npm run attach` (scripts/attach-terminal.ts) and `npm run vscode` (scripts/open-vscode.mjs) run.
// It asks the DAEMON to bring the container up and hold it — the lease, the editor lease the egress
// proxy admits the container's credentials on, the Claude and Codex relayed logins, their refresh
// (gateway/terminal-attach.ts) — then runs the command, and closes the connection when it ends,
// which releases all of it. Node built-ins only: no database, no settings, no credential ever
// passes through here.
import net from "node:net";
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import {
  isTerminalAttachLane, terminalAttachSocketPath, TERMINAL_ATTACH_VERSION,
  type TerminalAttachLane, type TerminalAttachPurpose, type TerminalAttachRequest,
} from "./terminal-attach-protocol.ts";

export const ATTACH_USAGE = "Usage: npm run attach -- <channel id | slug | exact name> [--lane admin|project] [--project-session | --private-owner <id>] [--clean] [--engine <license id>] [-- <command…>]";
/** The command a bare attach opens: a login shell, which re-asserts the image PATH. */
export const DEFAULT_ATTACH_COMMAND = Object.freeze(["bash", "-l"]);
const SIGNAL_EXIT: Readonly<Record<string, number>> = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 });
const RELEASE_WAIT_MS = 10_000;
const KILL_GRACE_MS = 5_000;

export type AttachArgs = { channel: string; lane: TerminalAttachLane; audience?: TerminalAttachRequest["audience"]; clean: boolean; engine: string; command: string[] };
export type Attached = { channel: string; slug: string; container: string; cwd: string; workDir: string; cli: string; lane: TerminalAttachLane; notes: string[] };

export function parseAttachArgs(argv: readonly string[]): { ok: true; args: AttachArgs } | { ok: false; error: string } {
  const split = argv.indexOf("--");
  const own = split === -1 ? [...argv] : argv.slice(0, split);
  const command = split === -1 ? [] : argv.slice(split + 1);
  const words: string[] = [];
  let lane: TerminalAttachLane = "admin";
  let audience: TerminalAttachRequest["audience"];
  let clean = false;
  let engine = "";
  for (let i = 0; i < own.length; i += 1) {
    const arg = own[i];
    if (arg === "--clean") clean = true;
    else if (arg === "--project-session" || arg === "--private-owner") {
      if (audience) return { ok: false, error: "Select one session audience." };
      if (arg === "--project-session") audience = { kind: "project" };
      else {
        const ownerId = own[++i];
        if (!ownerId?.trim()) return { ok: false, error: "--private-owner needs an account id" };
        audience = { kind: "private", ownerId };
      }
    } else if (arg === "--lane" || arg.startsWith("--lane=")) {
      const value = arg === "--lane" ? own[++i] : arg.slice("--lane=".length);
      if (!isTerminalAttachLane(value)) return { ok: false, error: `--lane is "admin" or "project"\n${ATTACH_USAGE}` };
      lane = value;
    } else if (arg === "--engine" || arg.startsWith("--engine=")) {
      engine = String(arg === "--engine" ? own[++i] ?? "" : arg.slice("--engine=".length));
      if (!engine) return { ok: false, error: `--engine needs a license id\n${ATTACH_USAGE}` };
    } else if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}\n${ATTACH_USAGE}` };
    else words.push(arg);
  }
  const channel = words.join(" ").trim();
  if (!channel) return { ok: false, error: ATTACH_USAGE };
  return { ok: true, args: { channel, lane, ...(audience ? { audience } : {}), clean, engine, command } };
}

export type AttachConnection = { attached: Attached; close(): Promise<void> };
type OpenOptions = { socketPath?: string; connect?: (path: string) => net.Socket; onProgress?: (line: string) => void };

/**
 * Ask the daemon for the attach. Resolves once the container is up and the logins are placed;
 * rejects with the daemon's sentence. `close()` ends the request and waits (bounded) for the
 * daemon to say it released everything.
 */
export function openTerminalAttach(request: Omit<TerminalAttachRequest, "v">, { socketPath = terminalAttachSocketPath(), connect = (file) => net.connect(file), onProgress = () => {} }: OpenOptions = {}): Promise<AttachConnection> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    let attached: Attached | null = null;
    let released = false;
    const releaseWaiters: Array<() => void> = [];
    const markReleased = () => { released = true; for (const wake of releaseWaiters.splice(0)) wake(); };
    const close = (): Promise<void> => new Promise((done) => {
      if (released || socket.destroyed) { markReleased(); done(); return; }
      const timer = setTimeout(() => { socket.destroy(); markReleased(); }, RELEASE_WAIT_MS);
      timer.unref?.();
      releaseWaiters.push(() => { clearTimeout(timer); done(); });
      try { socket.end(); } catch { socket.destroy(); markReleased(); }
    });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ v: TERMINAL_ATTACH_VERSION, ...request })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let message: Record<string, unknown>;
        try { message = JSON.parse(line); } catch { continue; }
        if (typeof message.progress === "string") onProgress(message.progress);
        else if (message.released === true) markReleased();
        else if (message.ok === true && !attached) {
          attached = message as unknown as Attached;
          resolve({ attached, close });
        } else if (message.ok === false && !attached) {
          reject(new Error(String(message.error || "the gateway refused the attach")));
          socket.destroy();
        }
      }
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (!attached) {
        reject(new Error(["ENOENT", "ECONNREFUSED"].includes(String(error?.code))
          ? `The gateway is not answering on ${socketPath}: it is not running, or it runs an older version than this checkout. Start or update the gateway and try again.`
          : `Could not reach the gateway (${error?.message || error}).`));
      }
      markReleased();
    });
    socket.on("close", () => {
      if (!attached) reject(new Error("The gateway closed the attach before the container was ready."));
      markReleased();
    });
  });
}

/** The argv for `<cli> exec`: interactive with a TTY only when the helper has one. */
export function attachExecArgs(attached: Attached, command: readonly string[], { tty = false, term = "" }: { tty?: boolean; term?: string } = {}): string[] {
  return [
    "exec", "-i", ...(tty ? ["-t"] : []), ...(tty && term ? ["--env", `TERM=${term}`] : []),
    "-w", attached.cwd, attached.container,
    ...(command.length ? command : DEFAULT_ATTACH_COMMAND),
  ];
}

type SignalSource = { on(signal: NodeJS.Signals, handler: () => void): unknown; off(signal: NodeJS.Signals, handler: () => void): unknown };
export type RunAttachDeps = {
  open?: typeof openTerminalAttach;
  spawn?: (bin: string, args: string[]) => ChildProcess;
  signals?: SignalSource;
  tty?: boolean;
  term?: string;
  stderr?: (line: string) => void;
};

/**
 * Attach, run the command in the container with this terminal's stdio, and release. Returns the
 * exit code to leave with: the command's own, 128 + n when it (or this helper) ended on a signal,
 * 1 when the attach itself failed.
 */
export async function runTerminalAttach(args: AttachArgs, {
  open = openTerminalAttach,
  spawn = (bin, argv) => spawnProcess(bin, argv, { stdio: "inherit" }),
  signals = process as unknown as SignalSource,
  tty = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  term = process.env.TERM || "",
  stderr = (line) => process.stderr.write(`${line}\n`),
}: RunAttachDeps = {}): Promise<number> {
  let connection: AttachConnection;
  try {
    connection = await open({ channel: args.channel, lane: args.lane, ...(args.audience ? { audience: args.audience } : {}), clean: args.clean, engine: args.engine, purpose: "terminal" as TerminalAttachPurpose }, { onProgress: (line) => stderr(line) });
  } catch (error) {
    stderr(String((error as Error)?.message || error));
    return 1;
  }
  const { attached } = connection;
  for (const note of attached.notes || []) stderr(`note: ${note}`);
  let received = "";
  const handlers = new Map<NodeJS.Signals, () => void>();
  try {
    const child = spawn(attached.cli, attachExecArgs(attached, args.command, { tty, term }));
    const exited = new Promise<number>((resolve) => {
      child.once("error", (error) => { stderr(`could not start ${attached.cli}: ${error?.message || error}`); resolve(1); });
      child.once("exit", (code, signal) => resolve(code ?? (signal ? (SIGNAL_EXIT[signal] ?? 128 + 15) : 1)));
    });
    // A signal to the helper goes on to the command and the helper waits for it to end, so the
    // release below always runs; a command that ignores it is killed after a grace period.
    for (const name of Object.keys(SIGNAL_EXIT) as NodeJS.Signals[]) {
      const handler = () => {
        received ||= name;
        try { child.kill(name); } catch { /* already gone */ }
        const hard = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, KILL_GRACE_MS);
        hard.unref?.();
      };
      handlers.set(name, handler);
      signals.on(name, handler);
    }
    const code = await exited;
    return received ? SIGNAL_EXIT[received] : code;
  } finally {
    for (const [name, handler] of handlers) signals.off(name, handler);
    await connection.close();
  }
}
