// The operator's settings socket: the facts the daemon's service (./settings-socket.ts) and the
// operator's command (scripts/settings.ts, `npm run settings`) share. Node built-ins and the
// runtime root only, so the command reaches a running gateway without opening the database.
//
// Where: a unix socket under the runtime root's `config/` directory, beside the terminal attach
// socket (./terminal-attach-protocol.ts) and for the same reason: that directory is 0700 and the
// daemon user's own, no channel container mounts the runtime root, and an Admin channel given
// the operator's whole home sees `config/` only as an empty tmpfs. Only the gateway's own OS
// account on the gateway machine reaches it — the account that can already edit settings.json.
import net from "node:net";
import path from "node:path";
import { gatewayRoot } from "../config/runtime-root.ts";

export const SETTINGS_SOCKET_VERSION = 1;
/** One request line: a setup document with a service-account key or two fits many times over. */
export const SETTINGS_SOCKET_REQUEST_LIMIT = 2 * 1024 * 1024;
export const SETTINGS_SOCKET_OPS = Object.freeze(["status", "schema", "get", "export", "plan", "apply"] as const);
export type SettingsSocketOp = (typeof SETTINGS_SOCKET_OPS)[number];

export function settingsSocketPath(): string {
  return path.join(gatewayRoot(), "config", "settings", "control.sock");
}

/** The one line the command sends. `setup` is the document (plan, apply); `keys` narrows `get`. */
export interface SettingsSocketRequest {
  v: number;
  op: SettingsSocketOp;
  keys: string[];
  setup: unknown;
}

/** A request as received: every field checked. Returns the request or the sentence the command prints. */
export function readSettingsSocketRequest(raw: unknown): { ok: true; request: SettingsSocketRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "malformed settings request" };
  const value = raw as Record<string, unknown>;
  if (value.v !== SETTINGS_SOCKET_VERSION) {
    return { ok: false, error: `this command speaks settings version ${String(value.v)}, the gateway speaks ${SETTINGS_SOCKET_VERSION} — run it from the gateway's own checkout` };
  }
  if (!(SETTINGS_SOCKET_OPS as readonly unknown[]).includes(value.op)) return { ok: false, error: `unknown settings operation ${JSON.stringify(value.op)}` };
  const keys = Array.isArray(value.keys) ? value.keys.filter((key): key is string => typeof key === "string" && key.length > 0 && key.length <= 200).slice(0, 500) : [];
  return { ok: true, request: { v: SETTINGS_SOCKET_VERSION, op: value.op as SettingsSocketOp, keys, setup: value.setup } };
}

export type SettingsSocketReply = { ok: true; [field: string]: unknown } | { ok: false; error: string; [field: string]: unknown };

/**
 * Send one request and read the one reply line. Rejects only when the socket cannot be reached or
 * answers with something that is not a reply; a refusal is a reply.
 */
export function askSettingsSocket(request: Omit<SettingsSocketRequest, "v">, { socketPath = settingsSocketPath(), timeoutMs = 10 * 60_000 } = {}): Promise<SettingsSocketReply> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error: Error | null, reply?: SettingsSocketReply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve(reply as SettingsSocketReply);
    };
    const timer = setTimeout(() => finish(new Error("the gateway did not answer in time")), timeoutMs);
    timer.unref?.();
    socket.once("connect", () => socket.write(`${JSON.stringify({ v: SETTINGS_SOCKET_VERSION, ...request })}\n`));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("error", (error) => finish(error));
    socket.once("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      try {
        const reply = JSON.parse(text) as SettingsSocketReply;
        if (!reply || typeof reply !== "object" || typeof reply.ok !== "boolean") throw new Error("not a reply");
        finish(null, reply);
      } catch { finish(new Error("the gateway closed the connection without an answer")); }
    });
  });
}
