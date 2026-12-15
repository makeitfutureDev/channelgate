// The operator terminal attach (`npm run attach`, `npm run vscode`): the facts the daemon's
// service (terminal-attach.ts) and the operator's helper (terminal-attach-client.ts) share. Node
// built-ins and the runtime root only, so the helper loads without opening the database.
//
// Where: a unix socket under the runtime root's `config/` directory. That directory is 0700 and
// the daemon user's own (config/harden.js), no channel container mounts the runtime root, and an
// Admin channel given the operator's whole home sees `config/` only as an empty tmpfs
// (runtimes/container/operator-home-masks.ts) — so only the operator's own shell on the host can
// reach it, which is exactly who already has full authority over every channel container.
import type { SessionAudience } from "../runtimes/container/audience.ts";
import path from "node:path";
import { gatewayRoot } from "../config/runtime-root.ts";

export const TERMINAL_ATTACH_VERSION = 1;
export const TERMINAL_ATTACH_HEADER_LIMIT = 8 * 1024;
export const TERMINAL_ATTACH_LANES = Object.freeze(["admin", "project"] as const);
export type TerminalAttachLane = (typeof TERMINAL_ATTACH_LANES)[number];
/** What the attach is for: a terminal exec'd into the container, or a VS Code window attached to it. */
export type TerminalAttachPurpose = "terminal" | "editor";

export function terminalAttachSocketPath(): string {
  return path.join(gatewayRoot(), "config", "terminal", "attach.sock");
}

/** The one line the helper sends. `engine` is the session's license id when it opens one. */
export type TerminalAttachRequest = {
  v: number;
  channel: string;
  lane: TerminalAttachLane;
  audience?: SessionAudience;
  clean: boolean;
  engine: string;
  purpose: TerminalAttachPurpose;
};

/** Lines the daemon answers with: progress while the container comes up, then one verdict. */
export type TerminalAttachReply =
  | { progress: string }
  | { ok: true; channel: string; slug: string; container: string; cwd: string; workDir: string; cli: string; lane: TerminalAttachLane; notes: string[] }
  | { ok: false; error: string };

export function isTerminalAttachLane(value: unknown): value is TerminalAttachLane {
  return TERMINAL_ATTACH_LANES.includes(value as TerminalAttachLane);
}

// A header as received: every field checked, nothing else carried. Returns the request or the
// sentence the helper prints.
export function readTerminalAttachRequest(raw: unknown): { ok: true; request: TerminalAttachRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "malformed attach request" };
  const value = raw as Record<string, unknown>;
  if (value.v !== TERMINAL_ATTACH_VERSION) return { ok: false, error: `this helper speaks attach version ${String(value.v)}, the gateway speaks ${TERMINAL_ATTACH_VERSION} — run the helper from the gateway's own checkout` };
  const channel = typeof value.channel === "string" ? value.channel.trim() : "";
  if (!channel || channel.length > 512) return { ok: false, error: "name the conversation: its channel id, slug or exact name" };
  const lane = value.lane ?? "admin";
  if (!isTerminalAttachLane(lane)) return { ok: false, error: `--lane is "admin" or "project", not ${JSON.stringify(lane)}` };
  const engine = typeof value.engine === "string" ? value.engine.trim() : "";
  if (engine.length > 128 || /[^A-Za-z0-9_.-]/.test(engine)) return { ok: false, error: "--engine names a license id" };
  const audience = value.audience as SessionAudience | undefined;
  if (audience !== undefined && !(audience?.kind === "project" || (audience?.kind === "private" && typeof audience.ownerId === "string" && audience.ownerId.trim() && audience.ownerId.length <= 512))) return { ok: false, error: "Invalid session audience" };
  const purpose = value.purpose === "editor" ? "editor" : "terminal";
  return { ok: true, request: { v: TERMINAL_ATTACH_VERSION, channel, lane, ...(audience ? { audience } : {}), clean: value.clean === true, engine, purpose } };
}
