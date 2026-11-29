// Session controls the non-Slack surfaces share (Teams and Google Chat ingest): the in-thread
// counterparts of Slack's `/context`, `/compact`, the pending-work view and native `/loop`
// pacing. Everything here is scoped to ONE session — the conversation plus the session key
// ingest derived for the message (a native thread, a group chat's synthetic `group:<root>` key or
// the conversation itself for a personal chat) — and follows the non-Slack author rule: only the
// person who started a piece of work, or an organization admin, may stop it.
//
// Loops are the harness's own `/loop` (gateway/loops.js adopts its ScheduleWakeup/CronCreate
// pacing as durable schedule rows). This module arms them after a delivered foreground turn,
// shows them, stops them, and lets a scheduled tick wait for the same session lane a person's
// turn uses, so a tick and a typed request never resume one engine session at the same time.
import { applyLoopWakeup, loopStopNotice, stopLoops, threadLoops } from "../gateway/loops.js";
import { contextUsageFor } from "../gateway/model-info.js";
import { resolveThreadEngine } from "../gateway/thread-engine.js";
import { engineSupports, harnessOf } from "../engines/registry.js";
import { harnessLabel } from "../engines/license-state.js";
import { nextCronRun } from "../util/cron.js";
import { zonedStamp } from "../util/timezone.js";

// The typed session controls answered before any engine runs. `/loop` alone, `/loop status` and
// `/loop stop` are controls; `/loop <interval> <task>` is a request for the harness's own `/loop`
// skill and runs as an ordinary turn. `/compact` is a turn on engines that compact natively, so it
// is deliberately absent: only its refusal is answered here.
export const SESSION_CONTROL_COMMAND = /^\/(?:(?:tasks|context)(?:\s|$)|loop(?:\s+(?:status|stop))?\s*$)/i;

// What a loop announcement tells people on surfaces without Slack's bare `stop` word.
export const LOOP_STOP_HINT = "End it with `/loop stop` in this session (mention me outside a personal chat); `/stop` also ends it.";

type Reply = (text: string) => Promise<unknown>;
type Message = { conversationId: string; userId: string; trigger?: string; text: string };
type LoopRow = {
  id: string; createdBy?: string; enabled?: boolean; cron?: string; runAt?: string; once?: boolean;
  ticksRemaining?: number; loopReason?: string; prompt?: string; description?: string;
};
type Pending = { count: number; authors: string[] };
type LaneWork = { active: { author: string; kind: string }[]; clearing: boolean };
export type SessionLanes = {
  execute(input: { message: { conversationId: string; userId: string }; sessionKey: string; kind?: string; origin?: string;
    queued: (text: string) => Promise<unknown>; work: (signal: AbortSignal) => Promise<unknown> }): Promise<unknown>;
  sessionWork?(conversationId: string, sessionKey: string): LaneWork;
  abortKind?(conversationId: string, sessionKey: string, kind: string): number;
};

// ── /context ──────────────────────────────────────────────────────────────────────────────────
// Like Slack's, the figure is the latest request's input against the harness-reported window,
// held in memory per session (a restart forgets it, exactly as on Slack). Bounded so a busy
// gateway cannot grow it without limit.
const CONTEXT_LIMIT = 2_000;
type ContextRecord = { input: number; window: number | null; percent: number | null; model: string };
const contexts = new Map<string, ContextRecord>();
const keyOf = (conversationId: string, sessionKey: string): string => JSON.stringify([conversationId, sessionKey]);

export function recordSessionContext(conversationId: string, sessionKey: string, result: Record<string, unknown> | null | undefined): void {
  if (!conversationId || !sessionKey || !result) return;
  const usage = contextUsageFor(result) as { tokens: number | null; window: number | null; percent: number | null };
  if (!usage.tokens) return;
  const key = keyOf(conversationId, sessionKey);
  contexts.delete(key);
  contexts.set(key, { input: usage.tokens, window: usage.window || null, percent: usage.percent ?? null, model: String(result.model || "") });
  while (contexts.size > CONTEXT_LIMIT) contexts.delete(contexts.keys().next().value as string);
}

export function forgetSessionContext(conversationId: string, sessionKey: string): void {
  contexts.delete(keyOf(conversationId, sessionKey));
}

export function sessionContextText(conversationId: string, sessionKey: string): string {
  const c = contexts.get(keyOf(conversationId, sessionKey));
  if (!c) return "No context figure for this session yet. Send a request first; the figure is kept until the gateway restarts.";
  const share = c.window ? `${c.percent}% of ${c.window.toLocaleString("en-US")}` : "window not reported by the harness";
  return `🧠 Context: ~${c.input.toLocaleString("en-US")} tokens (${share})${c.model ? ` · model ${c.model}` : ""}. Use /compact on Claude Code to shrink it, or /clear to start fresh.`;
}

// ── loops ─────────────────────────────────────────────────────────────────────────────────────
function nextTick(row: LoopRow): string {
  if (row.enabled === false) return "paused";
  const at = row.cron ? nextCronRun(row.cron) : row.runAt ? new Date(row.runAt) : null;
  return at && Number.isFinite(at.getTime()) ? zonedStamp(at) : "not scheduled";
}

function preview(value: unknown, max = 140): string {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function sessionLoopLines(conversationId: string, sessionKey: string, viewerId: string): string[] {
  const rows = threadLoops(conversationId, sessionKey) as LoopRow[];
  return rows.map((row) => {
    const cadence = row.cron ? `every \`${row.cron}\`` : "self-paced";
    const left = Number.isFinite(Number(row.ticksRemaining)) ? `${Number(row.ticksRemaining)} tick${Number(row.ticksRemaining) === 1 ? "" : "s"} left` : "tick budget unknown";
    const owner = row.createdBy && row.createdBy === viewerId ? "started by you" : "started by another participant";
    const task = preview(row.loopReason || row.description || row.prompt);
    return `🔁 Loop (${cadence}): next tick ${nextTick(row)} · ${left} · ${owner}${task ? ` — “${task}”` : ""}.`;
  });
}

const NO_LOOP = "No loop is running in this session. On Claude Code, ask for one in plain words (`keep checking the deploy every 5 minutes until it finishes`) or with `/loop 5m <task>`; each loop has a finite tick budget. Codex cannot pace a loop, so ask it for a schedule instead.";

// Arm the session's loop from a delivered turn's pacing decision and announce it in the session.
// A refusal is announced too (applyLoopWakeup), because a loop that silently fails to arm looks
// exactly like one that finished.
export async function armSessionLoop({ connector, message, slug, sessionKey, wakeup, log = console }: {
  connector: unknown; message: Message; slug: string; sessionKey: string; wakeup: unknown; log?: { warn?: (text: string) => void };
}): Promise<unknown> {
  if (!wakeup) return null;
  try {
    return await (applyLoopWakeup as unknown as (input: Record<string, unknown>) => Promise<unknown>)({ client: connector, channelId: message.conversationId, slug, threadTs: sessionKey, authorId: message.userId, wakeup });
  } catch (error) {
    log.warn?.(`[session-controls] loop could not be armed: ${(error as Error)?.message || error}`);
    return null;
  }
}

// Every loop row of the session the actor may stop: their own, or all of them for an admin. A row
// without a recorded creator belongs to nobody in particular, so only an admin may drop it.
export function loopsStoppableBy(conversationId: string, sessionKey: string, actorId: string, actorIsAdmin: boolean): { rows: LoopRow[]; refused: boolean } {
  const rows = threadLoops(conversationId, sessionKey) as LoopRow[];
  return { rows, refused: !actorIsAdmin && rows.some((row) => !row.createdBy || row.createdBy !== actorId) };
}

// Drop the session's pending ticks (durably, first) and abort a tick already running in its lane.
export function stopSessionLoops(conversationId: string, sessionKey: string, lanes?: SessionLanes | null): number {
  const dropped = (stopLoops as unknown as (channelId: string, threadTs: string) => unknown[])(conversationId, sessionKey).length;
  lanes?.abortKind?.(conversationId, sessionKey, "loop");
  return dropped;
}

// A scheduled loop tick joins the session lane (src/platforms/conversation-controls.js) of the
// surface that owns it, exactly as Slack's tick joins the per-thread run queue: it waits behind a
// running request, a request typed during the tick waits behind it, and `/stop` reaches it. The
// promise resolves once the tick owns the lane, with the function that hands the lane back. A
// lane that refused the tick (the session is being cleared, or it was stopped while waiting)
// resolves with the handle marked aborted.
export function enterConversationLane(lanes: SessionLanes, { conversationId, sessionKey, authorId, handle }: {
  conversationId: string; sessionKey: string; authorId: string; handle: { aborted: boolean; controller: AbortController };
}): Promise<() => void> {
  return new Promise((resolve) => {
    let release: () => void = () => {};
    const finished = new Promise<void>((done) => { release = done; });
    let entered = false;
    const stop = () => { handle.aborted = true; handle.controller.abort(); };
    const refused = () => { if (!entered) { handle.aborted = true; resolve(() => {}); } };
    Promise.resolve(lanes.execute({
      message: { conversationId, userId: authorId }, sessionKey, kind: "loop", origin: "loop_tick",
      // A tick announces itself through its own result; a "queued" line per tick would be noise.
      queued: async () => {},
      work: async (signal) => {
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
        entered = true;
        resolve(release);
        try { await finished; } finally { signal.removeEventListener("abort", stop); }
      },
    })).then(refused, refused);
  });
}

// ── the commands ──────────────────────────────────────────────────────────────────────────────
const REFUSED = "Only the person who started it or an administrator may stop another person’s loop.";

async function compactCommand({ slug, sessionKey, meta, reply }: { slug: string; sessionKey: string; meta: Record<string, unknown>; reply: Reply }): Promise<boolean> {
  const engine = await resolveThreadEngine(slug, sessionKey, meta);
  // Claude Code compacts natively: the text runs as an ordinary turn, like Slack's passthrough.
  if (engineSupports(engine, "compact")) return false;
  await reply(`${harnessLabel(harnessOf(engine)) || "This harness"} doesn’t support /compact. Use /clear to start this session fresh.`);
  return true;
}

function tasksText({ message, sessionKey, lanes, pending }: { message: Message; sessionKey: string; lanes?: SessionLanes | null; pending: Pending }): string {
  const work = lanes?.sessionWork?.(message.conversationId, sessionKey) || { active: [], clearing: false };
  const requests = work.active.filter((job) => job.kind !== "loop");
  const ticks = work.active.filter((job) => job.kind === "loop");
  const mine = (authors: string[]) => authors.length && authors.every((author) => author === message.userId);
  const lines = ["**Pending tasks in this session**"];
  if (work.clearing) lines.push("🧹 This session is being cleared.");
  lines.push(requests.length
    ? `▶️ Running: ${requests.length} request${requests.length === 1 ? "" : "s"} (${mine(requests.map((job) => job.author)) ? "yours" : "including another person’s"}).`
    : ticks.length ? "▶️ Running: a loop tick." : "▶️ Running: nothing.");
  lines.push(pending.count
    ? `⏳ Queued: ${pending.count} request${pending.count === 1 ? "" : "s"} (${mine(pending.authors) ? "yours" : "including another person’s"}).`
    : "⏳ Queued: nothing.");
  const loops = sessionLoopLines(message.conversationId, sessionKey, message.userId);
  lines.push(...(loops.length ? loops : ["🔁 Loop: none."]));
  lines.push("Controls: `/stop` stops this session’s running and queued work and its loop; `/loop stop` ends only the loop; `/jobs` lists background jobs. Only the person who started a piece of work or an administrator may stop it.");
  return lines.join("\n\n");
}

export async function sessionControlCommand({ message, sessionKey, slug, meta, authorIsAdmin, reply, lanes = null, pendingForSession = null }: {
  message: Message; sessionKey: string; slug: string; meta: Record<string, unknown>; authorIsAdmin: boolean; reply: Reply;
  lanes?: SessionLanes | null; pendingForSession?: ((scope: { conversationId: string; sessionKey: string }) => Promise<Pending | null>) | null;
}): Promise<boolean> {
  // Reaction targets and other content are never a second person's command.
  if (message.trigger === "reaction") return false;
  const text = String(message.text || "").trim();
  if (/^\/compact\s*$/i.test(text)) return compactCommand({ slug, sessionKey, meta, reply });
  if (!SESSION_CONTROL_COMMAND.test(text)) return false;
  const [name = "", arg = ""] = text.slice(1).split(/\s+/, 2).map((part) => part.toLowerCase());
  if (name === "context") {
    await reply(sessionContextText(message.conversationId, sessionKey));
    return true;
  }
  if (name === "tasks") {
    const pending = (await pendingForSession?.({ conversationId: message.conversationId, sessionKey })) || { count: 0, authors: [] };
    await reply(tasksText({ message, sessionKey, lanes, pending }));
    return true;
  }
  // /loop, /loop status, /loop stop
  if (arg !== "stop") {
    const lines = sessionLoopLines(message.conversationId, sessionKey, message.userId);
    await reply(lines.length ? `${lines.join("\n\n")}\n\n${LOOP_STOP_HINT}` : NO_LOOP);
    return true;
  }
  const { rows, refused } = loopsStoppableBy(message.conversationId, sessionKey, message.userId, authorIsAdmin);
  if (!rows.length) { await reply("No loop is running in this session."); return true; }
  if (refused) { await reply(REFUSED); return true; }
  await reply(loopStopNotice(stopSessionLoops(message.conversationId, sessionKey, lanes)));
  return true;
}
