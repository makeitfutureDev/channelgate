// The operator's settings socket, daemon side: `npm run settings` on the gateway machine asks the
// RUNNING gateway to show, plan or apply a setup document (./gateway-setup.ts), so a change made
// from a terminal is validated, audited and followed by its effects (a Slack reconnect, the run
// slots, the default license) exactly as one saved on the admin dashboard — and nobody edits
// settings.json under a live daemon. While no gateway runs, the same command applies the same
// document directly on the runtime root (scripts/settings.ts).
//
// Authority: reaching the socket. It sits in the runtime root's 0700 `config/` directory
// (./settings-socket-protocol.ts), so the caller is the gateway's own OS account: the operator.
// Every applied change is audited as `operator:terminal`.
//
// One connection carries one request line and gets one reply line. Applies run one at a time.
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { applySettingsToEnv } from "../config/settings.js";
import { applySetup, exportSetup, planSetup, readSetupDocument, setupReadiness, setupSchema, setupValues } from "./gateway-setup.ts";
import {
  SETTINGS_SOCKET_REQUEST_LIMIT, readSettingsSocketRequest, settingsSocketPath,
  type SettingsSocketReply, type SettingsSocketRequest,
} from "./settings-socket-protocol.ts";
import { isShuttingDown } from "./shutdown.js";
import { probeUnixSocket } from "./ssh-broker.js";

export const SETTINGS_SOCKET_ACTOR = "operator:terminal";
export const SETTINGS_SOCKET_SOURCE = "terminal";
export const SETTINGS_HEADER_TIMEOUT_MS = 15_000;

type Log = { log?: (line: string) => void; warn?: (line: string) => void };
interface State {
  server: net.Server | null;
  path: string;
  log: Log;
  slack: unknown;
  headerTimeoutMs: number;
  conns: Set<net.Socket>;
  /** The tail of the apply queue: one document is applied at a time. */
  applying: Promise<unknown>;
}
let active: State | null = null;

const probe = probeUnixSocket as (file: string) => Promise<"live" | "stale" | "absent" | "unknown">;

function answer(socket: net.Socket, reply: SettingsSocketReply): void {
  try { if (!socket.destroyed && socket.writable) socket.end(`${JSON.stringify(reply)}\n`); } catch { /* peer gone */ }
}

/** Who an offline apply is audited as acting through: the same operator, with no gateway running. */
export const SETTINGS_OFFLINE_SOURCE = "terminal-offline";

/**
 * One request, answered: what the socket carries, and what the command runs itself while no
 * gateway is running (`running: false` — the change is stored and audited, and its effects are
 * the next boot's).
 */
export async function serveSettingsRequest(request: SettingsSocketRequest, { slack = null as unknown, running = true } = {}): Promise<SettingsSocketReply> {
  if (request.op === "status") return { ok: true, running, missing: await setupReadiness() };
  if (request.op === "schema") return { ok: true, settings: setupSchema() };
  if (request.op === "get") {
    const values = setupValues(request.keys);
    return Array.isArray(values) ? { ok: true, settings: values } : values;
  }
  if (request.op === "export") return { ok: true, setup: await exportSetup() };
  const read = readSetupDocument(request.setup);
  if (!read.ok) return read;
  if (request.op === "plan") {
    const plan = await planSetup(read.setup, { door: "terminal" });
    return plan.ok ? { ...plan, running } : plan;
  }
  const applied = await applySetup(read.setup, {
    door: "terminal", actor: SETTINGS_SOCKET_ACTOR, source: running ? SETTINGS_SOCKET_SOURCE : SETTINGS_OFFLINE_SOURCE, slack, effects: running,
  });
  // With no gateway running nothing copies the stored settings into the environment the
  // readiness check reads: do what the boot does.
  if (!running) (applySettingsToEnv as () => void)();
  return applied.ok ? { ...applied, running, missing: await setupReadiness() } : applied;
}

function acceptConnection(socket: net.Socket, state: State): void {
  const chunks: Buffer[] = [];
  let size = 0, settled = false;
  const deadline = setTimeout(() => {
    if (settled) return;
    settled = true;
    answer(socket, { ok: false, error: "settings request timed out" });
  }, state.headerTimeoutMs);
  deadline.unref?.();
  const onData = (chunk: Buffer): void => {
    if (settled) return;
    const nl = chunk.indexOf(0x0a);
    size += nl === -1 ? chunk.length : nl;
    if (size > SETTINGS_SOCKET_REQUEST_LIMIT) {
      settled = true;
      clearTimeout(deadline);
      answer(socket, { ok: false, error: "settings request too large" });
      return;
    }
    if (nl === -1) { chunks.push(chunk); return; }
    settled = true;
    clearTimeout(deadline);
    socket.removeListener("data", onData);
    socket.on("data", () => {});
    chunks.push(chunk.subarray(0, nl));
    let parsed: unknown;
    try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { answer(socket, { ok: false, error: "malformed settings request" }); return; }
    const read = readSettingsSocketRequest(parsed);
    if (!read.ok) { answer(socket, read); return; }
    const serve = (): Promise<SettingsSocketReply> => serveSettingsRequest(read.request, { slack: state.slack });
    // A read answers at once; an apply waits for the one before it.
    const run = read.request.op === "apply" ? (state.applying = state.applying.then(serve, serve)) as Promise<SettingsSocketReply> : serve();
    run.then((reply) => answer(socket, reply), (error) => {
      state.log.warn?.(`[settings] ${read.request.op} failed: ${(error as Error)?.message || error}`);
      answer(socket, { ok: false, error: `The gateway could not ${read.request.op} the settings: ${(error as Error)?.message || "internal error"}` });
    });
  };
  socket.on("data", onData);
  socket.on("error", () => clearTimeout(deadline));
}

/**
 * Bind the settings socket. Never throws and never fails the boot: a socket another live process
 * serves is left alone and said once.
 */
export async function startSettingsSocketService({ socketPath = settingsSocketPath(), log = console as Log, slack = null as unknown, headerTimeoutMs = SETTINGS_HEADER_TIMEOUT_MS } = {}): Promise<{ listening: boolean; path: string }> {
  if (active?.server) return { listening: true, path: active.path };
  const state: State = { server: null, path: socketPath, log, slack, headerTimeoutMs, conns: new Set(), applying: Promise.resolve() };
  active = state;
  try {
    const dir = path.dirname(socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const existing = await probe(socketPath);
    if (existing === "live" || existing === "unknown") {
      log.warn?.(`[settings] ${socketPath} is ${existing === "live" ? "already served by another process" : "in an unknown state"} — \`npm run settings\` stays off in this daemon`);
      return { listening: false, path: socketPath };
    }
    if (existing === "stale") rmSync(socketPath, { force: true });
    const server = net.createServer((socket) => {
      state.conns.add(socket);
      socket.once("close", () => state.conns.delete(socket));
      if (isShuttingDown()) { answer(socket, { ok: false, error: "the gateway is restarting — try again in a moment" }); return; }
      acceptConnection(socket, state);
    });
    server.on("error", (error) => log.warn?.(`[settings] socket error: ${error?.message || error}`));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    chmodSync(socketPath, 0o600);
    state.server = server;
    log.log?.(`[settings] operator settings on ${socketPath} (npm run settings)`);
  } catch (error) {
    log.warn?.(`[settings] operator settings unavailable (${(error as Error)?.message || error})`);
  }
  return { listening: Boolean(state.server), path: socketPath };
}

export async function stopSettingsSocketService(): Promise<void> {
  const state = active;
  active = null;
  if (!state) return;
  // An apply in flight finishes: a half-applied document is worse than a slower shutdown.
  await state.applying.catch(() => {});
  for (const socket of state.conns) { try { socket.destroy(); } catch { /* gone */ } }
  if (state.server) {
    await new Promise<void>((resolve) => state.server!.close(() => resolve()));
    rmSync(state.path, { force: true });
  }
}
