// How a cold turn's prompt reaches the Claude Code and Codex CLIs: on the command line, or, when
// it is too large for one argument, on stdin.
//
// Linux refuses any single argument over MAX_ARG_STRLEN (32 pages: 131,072 bytes with its NUL), and
// the spawn then fails with E2BIG before the engine starts. A turn's prompt is the person's message
// plus everything the gateway prepends (memory catalog, runtime identity, thread and stopped-turn
// context, Codex's skill catalogs, attachment notes), so it has no fixed size. Up to
// ARGV_PROMPT_LIMIT_BYTES the prompt rides argv exactly as it always has; above it the argument is
// left out (Claude Code: `-p` with no prompt) or replaced by `-` (Codex: `codex exec … -`, also
// after `resume <id>` and `fork <id>`), and the runner writes the same text to the child's stdin and
// closes it. Both CLIs document that form (`claude --help`: "Input must be provided either through
// stdin or as a prompt argument when using --print"; `codex exec --help`: "If not provided as an
// argument (or if `-` is used), instructions are read from stdin").
//
// The text is the flag-safe form on both paths (contract.js argvSafePrompt), so the model reads the
// same bytes whichever way they travelled. Nothing is cut: a prompt too large for the CLI or the
// model is refused by them, in their own words, instead of failing to start.
import { argvSafePrompt } from "./contract.js";

/**
 * The largest prompt sent as an argument, in UTF-8 bytes. Below the kernel's 131,071-byte limit with
 * room to spare, and the same bound the Antigravity runner uses for its argv form (agy-args.ts).
 */
export const ARGV_PROMPT_LIMIT_BYTES = 120 * 1024;

/** Exactly one of the two is set: the argument to put on the command line, or the stdin text. */
export type PromptHandover = { argv: string; stdin: null } | { argv: null; stdin: string };

/** Where this prompt goes: argv up to the limit, stdin above it. */
export function promptHandover(prompt: unknown): PromptHandover {
  const text = argvSafePrompt(prompt) as string;
  return Buffer.byteLength(text, "utf8") > ARGV_PROMPT_LIMIT_BYTES ? { argv: null, stdin: text } : { argv: text, stdin: null };
}

/** The spawn's stdio: stdin is piped only when the prompt rides it (an ignored stdin otherwise, as before). */
export function promptStdio(handover: PromptHandover): ["pipe" | "ignore", "pipe", "pipe"] {
  return [handover.stdin === null ? "ignore" : "pipe", "pipe", "pipe"];
}

type StdinChild = { stdin?: { on?: (event: string, listener: (...args: unknown[]) => void) => unknown; end?: (chunk: string) => unknown } | null };

/**
 * Hand the prompt over on the child's stdin and close it. A no-op for a prompt on argv. A child that
 * never started (a runtime's error child has no streams) or that exits before reading reports why
 * through its own "error" or "close" event, so a broken pipe here is not a second failure.
 */
export function deliverPromptStdin(child: StdinChild | null | undefined, handover: PromptHandover): void {
  if (handover.stdin === null) return;
  const stdin = child?.stdin;
  if (!stdin) return;
  stdin.on?.("error", () => { /* EPIPE: the close event says what happened */ });
  stdin.end?.(handover.stdin);
}
