// The daemon's side of an operator's terminal or VS Code window in a channel container
// (`npm run attach`, `npm run vscode`; the helper is terminal-attach-client.ts). The session
// command `/resume` and Settings → Diagnostics offer for a terminal on the gateway machine runs
// through it (runtimes/container/index.js resumeCommand).
//
// Why the DAEMON does this, not the helper process: a container behind the egress proxy can only
// be brought up by the process that serves its proxy listener, and only that process knows the
// container's real plan — a second process resolving the same target sees no egress service, so it
// computes a different container (no proxy mounts, the shared Codex sign-in mounted), a different
// credential form (the REAL relayed token instead of the channel's placeholder) and none of the
// daemon's leases, and its ensureUp rebuilds the box under whatever is running in it. Here the
// container comes up exactly as for a turn, and while the helper's connection stays open:
//  • the daemon holds a container lease (the idle reaper and a rebuild wait for it) and the signed
//    editor lease (runtimes/container/editor-lease.js), which is what the egress proxy admits the
//    container's relay, channel and organization grants on while no turn is live — never a
//    personal grant, and the monthly AI allowance rule (src/ee/limits.js engineRelayRefusal) still
//    applies at the proxy;
//  • the gateway's own Claude login is the editor relay (runtimes/container/vscode.js
//    holdEditorAttach: placeholder token file, wrapper, onboarding seed) where the conversation
//    approves it, and Codex's access-only relayed sign-in is placed for the license the session
//    ran on (ssh-session.js placeCodexLicense — the same rule as an SSH session and a turn),
//    both refreshed every 20 minutes.
// The connection closing — the command ended, the helper was interrupted or killed — releases all
// of it. Nothing here prints, logs or returns a token or a placeholder; the helper is told the
// container, the folder and the CLI, nothing else.
import net from "node:net";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  readTerminalAttachRequest, terminalAttachSocketPath, TERMINAL_ATTACH_HEADER_LIMIT,
  type TerminalAttachReply, type TerminalAttachRequest,
} from "./terminal-attach-protocol.ts";
import { findSshChannel, probeUnixSocket } from "./ssh-broker.js";
import { getChannelMeta } from "../config/store.js";
import { resolveRuntime } from "../runtimes/resolve.js";
import { containerRuntimeStatus } from "../runtimes/container/index.js";
import { holdEditorAttach, installSshCodexWrapper } from "../runtimes/container/vscode.js";
import { isShuttingDown } from "./shutdown.js";
import { logEvent } from "../util/logger.js";
import { placeCodexLicense, sshCodexLicense } from "./ssh-session.js";
import { engineRuntimeTarget } from "./engine-target.js";
import { selectableLicenses } from "./license-pool.js";
import { channelEngineRefusal, isChannelEngineApproved } from "./channel-engines.js";
import { isDefaultLicense, isEngineId, licenseLabel, licensesOfHarness } from "../engines/registry.js";
import { installRelayedCodexLogin } from "../engines/codex.js";
import { retireConversationPooled } from "../engines/session-pool.js";

export const TERMINAL_RELAY_REFRESH_MS = 20 * 60_000;
export const TERMINAL_HEADER_TIMEOUT_MS = 10_000;

type Meta = Record<string, unknown> & { channelId?: string };
type Entry = { slug: string; channelId: string; name?: string; meta?: Meta | null };
type Lease = { id: string; release(): void };
type Target = {
  slug: string; cwd: string; workDir: string; settings?: unknown; meta: Meta; runtimeScope?: string;
  container?: { name: string } | null;
  runtime: {
    acquireLease(target: Target, lease: { kind: string; id: string }): Lease;
    ensureUp(target: Target, options: { announce: (message: string) => void; lease: Lease }): Promise<unknown>;
  };
};
type Held = { notes: string[]; release(): Promise<void> };
type Log = { log?: (line: string) => void; warn?: (line: string) => void };

export type TerminalAttachDeps = {
  findChannel: (selector: string) => Promise<{ ok: true; entry: Entry } | { ok: false; error: string }>;
  resolveMeta: (entry: Entry) => Promise<Meta>;
  resolveTarget: (slug: string, meta: Meta, options: { isAdminAuthor: boolean; audience?: TerminalAttachRequest["audience"] }) => Target;
  cliBin: (target: Target) => Promise<string>;
  hold: (target: Target, options: Record<string, unknown>) => Promise<Held>;
  placeCodex: (target: Target, cliBin: string, license: string, meta: Meta) => Promise<string[]>;
  codexLicenseFor: (meta: Meta, engine: string) => { license: string; refusal: string };
  claudeRequiredFor: (meta: Meta, engine: string) => boolean;
  event: (name: string, fields: Record<string, unknown>) => Promise<unknown> | unknown;
  // Retires the conversation's warm engine processes (drained: a running turn finishes first) and
  // returns how many there were.
  retireWarm: (slug: string) => Promise<number>;
};

async function defaultResolveMeta(entry: Entry): Promise<Meta> {
  // effectiveMeta overlays a DM's org template; run.js is imported lazily (it is the heaviest
  // module in the daemon), as the SSH broker does.
  const { effectiveMeta } = await import("./run.js") as unknown as { effectiveMeta: (meta: Meta) => Meta };
  const meta = entry.meta || ((await getChannelMeta(entry.slug)) as Meta | null) || {};
  return effectiveMeta(meta);
}

async function defaultCliBin(target: Target): Promise<string> {
  const status = await containerRuntimeStatus(target.settings) as { cli?: { ok?: boolean; bin?: string; reason?: string } };
  if (!status.cli?.ok || !status.cli.bin) throw new Error(status.cli?.reason || "the container CLI is unavailable");
  return status.cli.bin;
}

// Which Codex license the container's `codex` is signed in to: the session's own when it ran on
// Codex (refused in words when the conversation may no longer use it), otherwise the one an SSH
// session would get (ssh-session.js sshCodexLicense). "" when the conversation may use none.
export function codexLicenseFor(meta: Meta, engine: string): { license: string; refusal: string } {
  const usable = selectableLicenses("codex", meta) as string[];
  if (engine && (licensesOfHarness("codex") as string[]).includes(engine)) {
    return usable.includes(engine)
      ? { license: engine, refusal: "" }
      : { license: "", refusal: channelEngineRefusal(meta, engine) || `${licenseLabel(engine)} is not usable in this conversation right now.` };
  }
  return { license: sshCodexLicense(meta) as string, refusal: "" };
}

// A session on the gateway's own Claude login cannot be opened without it, so the attach fails
// when the login cannot be relayed; for anything else a missing Claude login is only a note.
export function claudeRequiredFor(meta: Meta, engine: string): boolean {
  return Boolean(engine) && isDefaultLicense(engine) && (selectableLicenses("claude", meta) as string[]).includes(engine);
}

// Codex's half of the attach, run beside the Claude relay and on every refresh: the `codex`
// wrapper (which drops the container's ambient capabilities so the CLI's sandbox can start, as in
// an SSH session) and the access-only relayed sign-in of the selected license.
async function defaultPlaceCodex(target: Target, cliBin: string, license: string, meta: Meta): Promise<string[]> {
  const notes: string[] = [];
  await (installSshCodexWrapper as (target: Target, cliBin: string) => Promise<void>)(target, cliBin);
  if (!license) return ["no Codex license is usable in this conversation — codex here is not signed in"];
  const seat = (engineRuntimeTarget as (target: Target, engine: string) => Target)(target, license);
  const placed = await (placeCodexLicense as (target: Target, license: string, meta: Meta, install: unknown) => Promise<{ problem: string; routing: unknown }>)(seat, license, meta, installRelayedCodexLogin);
  if (placed.problem) notes.push(placed.problem);
  else if (placed.routing) notes.push(`${licenseLabel(license)} runs on a gateway-held credential and is not placed in an operator terminal — continue its sessions in chat or over SSH`);
  return notes;
}

const DEFAULT_DEPS: TerminalAttachDeps = {
  findChannel: findSshChannel as TerminalAttachDeps["findChannel"],
  resolveMeta: defaultResolveMeta,
  resolveTarget: resolveRuntime as unknown as TerminalAttachDeps["resolveTarget"],
  cliBin: defaultCliBin,
  hold: holdEditorAttach as unknown as TerminalAttachDeps["hold"],
  placeCodex: defaultPlaceCodex,
  codexLicenseFor,
  claudeRequiredFor,
  event: logEvent as TerminalAttachDeps["event"],
  retireWarm: async (slug) => ((await retireConversationPooled(slug)) as string[]).length,
};

type State = {
  server: net.Server | null;
  path: string;
  log: Log;
  deps: TerminalAttachDeps;
  refreshMs: number;
  headerTimeoutMs: number;
  conns: Set<net.Socket>;
  // Open attaches per container: the editor token file is removed when the last one closes.
  perContainer: Map<string, number>;
  attaches: Map<string, { id: string; slug: string; container: string; lane: string; purpose: string; startedAt: number }>;
};

function writeLine(socket: net.Socket, payload: TerminalAttachReply | { released: true }): void {
  try { if (!socket.destroyed && socket.writable) socket.write(`${JSON.stringify(payload)}\n`); } catch { /* peer gone */ }
}

const refuse = (socket: net.Socket, error: string): void => {
  writeLine(socket, { ok: false, error });
  socket.end();
};

/** One attach, from its validated request to the connection closing. Exported for the tests. */
export async function serveTerminalAttach(socket: net.Socket, request: TerminalAttachRequest, state: State): Promise<void> {
  const { deps, log } = state;
  if (isShuttingDown()) return refuse(socket, "the gateway is restarting — try again in a moment");
  const found = await deps.findChannel(request.channel);
  if (!found.ok) return refuse(socket, found.error);
  const entry = found.entry;
  const meta = { ...(await deps.resolveMeta(entry)), channelId: entry.channelId };
  // A `/clean` thread's session lives in the clean workspace: same container, other folder.
  const runMeta = request.clean ? { ...meta, cleanMode: true } : meta;
  let target: Target;
  try {
    target = deps.resolveTarget(entry.slug, runMeta, { isAdminAuthor: request.lane === "admin", ...(request.audience ? { audience: request.audience } : {}) });
  } catch (error) {
    return refuse(socket, String((error as Error)?.message || error));
  }
  const containerName = target?.container?.name || "";
  if (!containerName) {
    return refuse(socket, `${entry.name || entry.slug} does not run in a container, so there is nothing to attach to — run the engine's own resume command in its folder on this machine.`);
  }
  target = { ...target, meta: { ...target.meta, channelId: entry.channelId } };
  if (request.engine) {
    if (!isEngineId(request.engine)) return refuse(socket, `${request.engine} is not a license this gateway has.`);
    if (!isChannelEngineApproved(meta, request.engine)) return refuse(socket, channelEngineRefusal(meta, request.engine));
  }
  const codex = deps.codexLicenseFor(meta, request.engine);
  if (codex.refusal) return refuse(socket, codex.refusal);

  const id = randomUUID();
  // The lease comes FIRST, before ensureUp, like a turn's: the reaper cannot stop the container
  // between "it is up" and "the operator is inside", and a rebuild waits for the attach to end.
  const lease = target.runtime.acquireLease(target, { kind: "terminal", id });
  let held: Held | null = null;
  let counted = false;
  let done = false;
  const startedAt = Date.now();
  const finish = async (reason: string): Promise<void> => {
    if (done) return;
    done = true;
    state.attaches.delete(id);
    if (counted) {
      const left = (state.perContainer.get(containerName) || 1) - 1;
      if (left > 0) state.perContainer.set(containerName, left);
      else state.perContainer.delete(containerName);
    }
    try { await held?.release(); } catch (error) { log.warn?.(`[attach] ${entry.slug}: release failed: ${(error as Error)?.message || error}`); }
    lease.release();
    writeLine(socket, { released: true });
    try { socket.end(); } catch { /* gone */ }
    if (counted) {
      log.log?.(`[attach] ${request.purpose} ${id.slice(0, 8)} on ${entry.slug} (${containerName}) ended after ${Math.round((Date.now() - startedAt) / 1000)}s (${reason})`);
      // Whatever ran in the terminal may have continued one of this conversation's sessions (the
      // reply footer's resume command opens a thread's own session here). A warm engine process
      // still holds that session as it was before, so the conversation's warm processes go and
      // the next message of each thread resumes its session from the saved history.
      let retired = 0;
      try { retired = await deps.retireWarm(entry.slug); }
      catch (error) { log.warn?.(`[attach] ${entry.slug}: retiring warm sessions failed: ${(error as Error)?.message || error}`); }
      await deps.event("terminal_attach_end", { slug: entry.slug, channel: entry.channelId, container: containerName, lane: request.lane, purpose: request.purpose, attach: id, durationMs: Date.now() - startedAt, reason, warmRetired: retired });
    }
  };
  socket.once("end", () => { void finish("helper closed"); });
  socket.once("close", () => { void finish("connection closed"); });
  socket.on("error", () => { void finish("connection error"); });
  try {
    await target.runtime.ensureUp(target, { announce: (message: string) => writeLine(socket, { progress: String(message) }), lease });
    if (done) return;
    const cliBin = await deps.cliBin(target);
    state.perContainer.set(containerName, (state.perContainer.get(containerName) || 0) + 1);
    counted = true;
    state.attaches.set(id, { id, slug: entry.slug, container: containerName, lane: request.lane, purpose: request.purpose, startedAt });
    held = await deps.hold(target, {
      cliBin,
      logPrefix: "[attach]",
      log,
      refreshMs: state.refreshMs,
      claudeRequired: deps.claudeRequiredFor(meta, request.engine),
      prepareExtra: () => deps.placeCodex(target, cliBin, codex.license, meta),
      clearTokenOnRelease: () => !state.perContainer.has(containerName),
    });
    if (done) { await held.release(); return; }
    writeLine(socket, {
      ok: true, channel: entry.channelId, slug: entry.slug, container: containerName, cwd: target.cwd, workDir: target.workDir,
      cli: cliBin, lane: request.lane, notes: held.notes.map((note) => String(note).slice(0, 400)),
    });
    log.log?.(`[attach] ${request.purpose} ${id.slice(0, 8)} → ${entry.slug} (${containerName}, ${request.lane} lane)`);
    await deps.event("terminal_attach_start", { slug: entry.slug, channel: entry.channelId, container: containerName, lane: request.lane, purpose: request.purpose, attach: id, engine: request.engine });
  } catch (error) {
    writeLine(socket, { ok: false, error: `could not attach: ${String((error as Error)?.message || error).slice(0, 500)}` });
    await finish(`failed: ${String((error as Error)?.message || error).slice(0, 200)}`);
  }
}

// One header line, bounded and with a deadline; nothing after it is read.
function acceptConnection(socket: net.Socket, state: State): void {
  const chunks: Buffer[] = [];
  let size = 0;
  let settled = false;
  const deadline = setTimeout(() => {
    if (settled) return;
    settled = true;
    refuse(socket, "attach request timed out");
  }, state.headerTimeoutMs);
  deadline.unref?.();
  const onData = (chunk: Buffer): void => {
    if (settled) return;
    size += chunk.length;
    const nl = chunk.indexOf(0x0a);
    if (size > TERMINAL_ATTACH_HEADER_LIMIT && (nl === -1 || size - chunk.length + nl > TERMINAL_ATTACH_HEADER_LIMIT)) {
      settled = true;
      clearTimeout(deadline);
      refuse(socket, "attach request too large");
      return;
    }
    if (nl === -1) { chunks.push(chunk); return; }
    settled = true;
    clearTimeout(deadline);
    socket.removeListener("data", onData);
    chunks.push(chunk.subarray(0, nl));
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { refuse(socket, "malformed attach request"); return; }
    const read = readTerminalAttachRequest(parsed);
    if (!read.ok) { refuse(socket, read.error); return; }
    // Anything the helper sends from here on is ignored; its end or close is the release.
    socket.on("data", () => {});
    serveTerminalAttach(socket, read.request, state).catch((error) => {
      state.log.warn?.(`[attach] failed: ${(error as Error)?.message || error}`);
      refuse(socket, "internal error");
    });
  };
  socket.on("data", onData);
  socket.on("error", () => clearTimeout(deadline));
}

let active: State | null = null;

/**
 * Bind the attach socket. Never throws and never fails the boot: a socket another live process
 * serves (a second gateway on the same runtime root cannot exist — the singleton lock — but a test
 * daemon can) is left alone and said once.
 */
export async function startTerminalAttachService({
  socketPath = terminalAttachSocketPath(),
  log = console as Log,
  refreshMs = TERMINAL_RELAY_REFRESH_MS,
  headerTimeoutMs = TERMINAL_HEADER_TIMEOUT_MS,
  deps = {} as Partial<TerminalAttachDeps>,
} = {}): Promise<State> {
  if (active?.server) return active;
  const state: State = {
    server: null, path: socketPath, log, deps: { ...DEFAULT_DEPS, ...deps }, refreshMs, headerTimeoutMs,
    conns: new Set(), perContainer: new Map(), attaches: new Map(),
  };
  active = state;
  try {
    const dir = path.dirname(socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const existing = await probeUnixSocket(socketPath);
    if (existing === "live" || existing === "unknown") {
      log.warn?.(`[attach] ${socketPath} is ${existing === "live" ? "already served by another process" : "in an unknown state"} — operator terminal attach stays off in this daemon`);
      return state;
    }
    if (existing === "stale") rmSync(socketPath, { force: true });
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      state.conns.add(socket);
      socket.once("close", () => state.conns.delete(socket));
      if (isShuttingDown()) { refuse(socket, "the gateway is restarting — try again in a moment"); return; }
      acceptConnection(socket, state);
    });
    server.on("error", (error) => log.warn?.(`[attach] socket error: ${error?.message || error}`));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    chmodSync(socketPath, 0o600);
    state.server = server;
    log.log?.(`[attach] operator terminal attach on ${socketPath} (npm run attach, npm run vscode)`);
  } catch (error) {
    log.warn?.(`[attach] operator terminal attach unavailable (${(error as Error)?.message || error})`);
  }
  return state;
}

export async function stopTerminalAttachService(): Promise<void> {
  const state = active;
  active = null;
  if (!state) return;
  for (const socket of state.conns) { try { socket.destroy(); } catch { /* gone */ } }
  if (state.server) {
    await new Promise<void>((resolve) => state.server!.close(() => resolve()));
    rmSync(state.path, { force: true });
  }
}

/** The attaches open right now (no credential, no placeholder: names and times only). */
export function terminalAttachStatus(): { listening: boolean; path: string; attaches: Array<{ id: string; slug: string; container: string; lane: string; purpose: string; startedAt: number }> } {
  return { listening: Boolean(active?.server), path: active?.path || "", attaches: [...(active?.attaches.values() || [])] };
}
