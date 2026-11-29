// Stop hook: mechanical subagent-completion enforcement for gateway channels.
//
// A model-owned background subagent (Agent/Task with run_in_background) lives inside the engine
// process — a cold `claude -p` exits the moment the final answer is posted (killing the subagent
// mid-flight), and a warm process idles out shortly after. If the parent ends its turn while one
// is still running, the work is silently lost. Instructions alone can't prevent that, so this hook
// makes the HARNESS refuse: Claude Code invokes it on every attempted turn end with the live
// `background_tasks` list on stdin, and a {"decision":"block"} response forces the model to keep
// going, wait for its subagents, and incorporate their results.
//
// Scope: `type:"subagent"` and `type:"workflow"` entries. A background Agent reports as the former
// and a background Workflow as the latter, and both are model-owned in-engine work that dies with
// the turn, so matching only "subagent" let a running Workflow be orphaned silently. Background
// SHELL tasks (`type:"shell"`) are excluded on purpose — a deliberately long-lived process (dev
// server, watcher) would otherwise block the turn forever; durable shell work belongs to the
// daemon's run_in_background tool per the gateway-usage guide.
//
// Loop bounds: a hung subagent must not block the thread indefinitely, so the hook lets the stop
// through after MAX_BLOCKS blocks in one turn. The state is a tmpdir file keyed by session id (hooks
// are stateless processes); it is removed on every clean allow AND on every release, so a warm
// session's next turn starts from zero instead of releasing at once. That release is never silent:
// it carries a `systemMessage` (and the same line on stderr) naming the tasks whose work is being
// abandoned, because an invisible drop looks exactly like a clean finish to everyone reading the
// thread.
//
// The Claude CLI enforces its own, lower bound on CONSECUTIVE blocks: CLAUDE_CODE_STOP_HOOK_BLOCK_CAP
// (8 by default in 2.1.318; 0 or negative disables it). Its counter resets whenever the model uses a
// tool, and when a block would exceed the cap — the 9th in a row by default — the CLI overrides the
// hook and ends the turn itself, with no systemMessage and with the parent's attempted finals already
// discarded: the thread got only a generic "finished without writing a reply" while the child kept
// running unseen. So the hook keeps two counts: the TOTAL (bounded by MAX_BLOCKS, so a parent that
// legitimately polls with TaskOutput between attempts still gets the full budget) and a CONSECUTIVE
// count that mirrors the CLI's — reset when the transcript shows a tool call since the last block —
// and releases, visibly, before the consecutive count would reach the CLI's override.
//
// No dependencies, no gateway imports — this runs inside the sandboxed engine context, spawned by
// the Claude CLI itself. Exit 0 always; stdout carries the decision (no `decision` field = allow).
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const MAX_BLOCKS = 30;
// The Claude CLI's default CLAUDE_CODE_STOP_HOOK_BLOCK_CAP. The gateway also pins it in every Claude
// child's environment (engines/claude.js), so the CLI and this hook read the same number.
export const CLI_DEFAULT_BLOCK_CAP = 8;
// How much of the transcript appended since the last block is scanned for a tool call. The model's
// next tool call follows the block's feedback lines directly, so the head of the new region is
// enough; a larger region is read only up to this bound.
const TRANSCRIPT_SCAN_BYTES = 1024 * 1024;

// Consecutive blocks allowed before the valve releases: the CLI's cap, never above MAX_BLOCKS; with
// the CLI cap disabled (0 or negative) only MAX_BLOCKS applies. Unset or unparseable values take the
// CLI default — releasing early with a notice is the safe side of a guess.
export function blockLimit(env = process.env) {
  const raw = String(env?.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP ?? "").trim();
  const configured = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : CLI_DEFAULT_BLOCK_CAP;
  return configured > 0 ? Math.min(MAX_BLOCKS, configured) : MAX_BLOCKS;
}

// Did the model call a tool since the last block (transcript `offset`)? Reads only the bytes
// appended since then (bounded), one JSONL entry per line; an assistant entry with a tool_use block
// is a tool call. Also returns the transcript's current size, the next block's offset. Anything
// unreadable answers "no", which keeps the consecutive count — and the early release — on.
function toolUsedSince(transcriptPath, offset) {
  if (!transcriptPath) return { used: false, size: null };
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    if (!Number.isInteger(offset) || offset < 0 || size <= offset) return { used: false, size };
    const length = Math.min(size - offset, TRANSCRIPT_SCAN_BYTES);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, offset);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (offset + read < size) lines.pop(); // the last line may be cut at the bound
    for (const line of lines) {
      if (!line.includes("tool_use")) continue;
      try {
        const entry = JSON.parse(line);
        const content = entry?.message?.content;
        if (entry?.type === "assistant" && Array.isArray(content) && content.some((c) => c?.type === "tool_use")) {
          return { used: true, size };
        }
      } catch {
        /* a partial or foreign line */
      }
    }
    return { used: false, size };
  } catch {
    return { used: false, size: null };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function readState(counterFile) {
  if (!counterFile) return { total: 0, consecutive: 0, offset: null };
  let text;
  try {
    text = readFileSync(counterFile, "utf8");
  } catch {
    return { total: 0, consecutive: 0, offset: null }; // first block this turn
  }
  try {
    const state = JSON.parse(text);
    if (state && typeof state === "object") {
      return {
        total: Number.parseInt(state.total, 10) || 0,
        consecutive: Number.parseInt(state.consecutive, 10) || 0,
        offset: Number.isInteger(state.offset) ? state.offset : null,
      };
    }
    const legacy = Number.parseInt(String(state), 10) || 0; // a bare count from an older hook
    return { total: legacy, consecutive: legacy, offset: null };
  } catch {
    return { total: 0, consecutive: 0, offset: null };
  }
}

// Model-owned in-engine work that dies with the turn. A background `Agent` reports as "subagent",
// a background `Workflow` as "workflow"; a background `Bash` reports as "shell" and is excluded.
const BLOCKING_TYPES = new Set(["subagent", "workflow"]);
const RUNNING_STATUSES = new Set(["running", "pending", "in_progress"]);

export function decide(input, { counterDir = tmpdir(), env = process.env } = {}) {
  const tasks = Array.isArray(input?.background_tasks) ? input.background_tasks : [];
  const running = tasks.filter(
    (t) => t && BLOCKING_TYPES.has(String(t.type || "").toLowerCase()) && RUNNING_STATUSES.has(String(t.status || "").toLowerCase())
  );
  const session = String(input?.session_id || "").replace(/[^a-zA-Z0-9-]/g, "");
  const counterFile = session ? path.join(counterDir, `cg-stop-subagents-${session}`) : "";

  if (running.length === 0) {
    if (counterFile) rmSync(counterFile, { force: true });
    return null; // allow
  }

  const transcriptPath = typeof input?.transcript_path === "string" ? input.transcript_path : "";
  const state = readState(counterFile);
  const since = toolUsedSince(transcriptPath, state.offset);
  if (since.used) state.consecutive = 0; // the CLI's own consecutive count restarts on a tool call too
  const limit = blockLimit(env);
  const names = running.map((t) => `"${t.description || t.id}"`).join(", ");
  if (state.total >= MAX_BLOCKS || state.consecutive >= limit) {
    // Safety valve: a hung subagent must not wedge the thread, and the CLI must not get to end the
    // turn silently. Allow the stop, but SAY SO — the abandoned tasks are about to be killed with
    // the engine process and their work is lost. The state goes too: the next turn starts at zero.
    if (counterFile) rmSync(counterFile, { force: true });
    const why = state.total >= MAX_BLOCKS ? `${state.total} blocked stops` : `${state.total} blocked stops (${state.consecutive} in a row without a tool call)`;
    return {
      systemMessage:
        `Stop hook safety valve: releasing this turn after ${why} while ${running.length} background ` +
        `task(s) are still running (${names}). Their results are being abandoned — say so in your answer and re-launch ` +
        `anything that still matters as a durable background job.`,
    };
  }
  if (counterFile) {
    try {
      writeFileSync(counterFile, JSON.stringify({ total: state.total + 1, consecutive: state.consecutive + 1, offset: since.size }));
    } catch {
      /* counter is best-effort; blocking still works, just unbounded-guard-less */
    }
  }

  return {
    decision: "block",
    reason:
      `${running.length} background subagent/workflow task(s) still running (${names}). This Slack turn cannot end ` +
      `while work you launched is unfinished — it would be lost. Wait for each one (e.g. TaskOutput with wait, or ` +
      `the task tools), collect the results, and incorporate them before giving your final answer.`,
  };
}

// Entry point when invoked as a hook (stdin JSON in, optional decision JSON out).
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  let input = {};
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    /* unparseable input — allow the stop rather than wedge the turn */
  }
  const out = decide(input);
  // stderr as well as `systemMessage`: the transcript surfaces one and the hook log the other, and a
  // released valve must not be able to slip past both.
  if (out?.systemMessage) process.stderr.write(`${out.systemMessage}\n`);
  if (out) process.stdout.write(JSON.stringify(out));
}
