// The `agy -p` argv and the prompt it reads. Pure: the runner (engines/agy.ts) spawns, writes stdin
// and owns every file; this module only says what the command line and the stdin message are.
//
//   <launcher prefix> <bin> -p= --input-format stream-json --output-format stream-json
//     [--model=<slug>] [--conversation=<id>] --settings=<json>
//
// The prompt rides STDIN, always: one stream-json `user` event, then stdin is closed, which the CLI
// answers with exactly one turn and an exit (probe P7, agy 1.5.25). That keeps the prompt out of
// /proc/<pid>/cmdline and out of the argv size limit (200 KiB on argv fails with E2BIG). The CLI
// truncates a stdin message at about 192,000 bytes, so a longer prompt is written to a file and
// the stdin message tells the model to read it (agyStdinMessage). The argv form is kept for a caller
// that cannot pipe stdin, bounded at 120 KiB (agyArgvPrompt).
//
// Flags never passed, whatever the caller asks:
//   --sandbox                         the CLI's terminal sandbox fails inside the channel container,
//                                     which is the boundary (`enableTerminalSandbox: false` instead)
//   --mode                            `auto` is refused for API-key accounts; ChannelGate's Auto is
//                                     the approval hook answering auto_approve
//   --dangerously-skip-permissions    the admin bypass is the hook too (probe P4: the hook can
//                                     approve every action), so the network-off rules still hold
// There is no system-prompt flag: the per-attempt preambles ride the prompt itself.
import { argvSafePrompt } from "./contract.js";

/** Where the image puts the pinned CLI (containers/Containerfile, root-owned). */
export const AGY_IMAGE_BIN = "/opt/channelgate/bin/agy";

/** The largest prompt the argv form carries; 200 KiB failed with E2BIG, 120 KiB worked (P7). */
export const AGY_ARGV_PROMPT_LIMIT = 120 * 1024;

/**
 * The largest prompt sent inline on stdin. The CLI cuts a stdin user message at about 192,000
 * bytes (P7), and the JSON envelope and escaping add to the text, so this stays well under it.
 */
export const AGY_STDIN_INLINE_LIMIT = 180_000;

/** Flags the gateway never passes to `agy` (see the header). */
export const AGY_FORBIDDEN_FLAGS: readonly string[] = Object.freeze(["--sandbox", "--mode", "--dangerously-skip-permissions"]);

export type AgyArgsInput = {
  /** The run-home launcher the target supplies (`cg-agy <run-home> --`); empty runs the binary directly. */
  launcher?: readonly string[] | null;
  /** The CLI; defaults to the image's pinned binary. */
  bin?: string;
  /** The model slug; "" lets the CLI pick (it reports the one it runs in `init`). */
  model?: string;
  /** The conversation to resume; "" starts a new one. */
  conversationId?: string;
  /** The license's own settings keys (e.g. `modelProvider`), sent inline and never saved. */
  settings?: Record<string, unknown> | null;
  /** "stdin" (the default and the one the runner uses) or "argv" with the prompt below. */
  promptVia?: "stdin" | "argv";
  /** The prompt, read only for promptVia "argv". */
  prompt?: string;
};

/** A failure raised before anything was spawned: nothing ran, so it is always replay-safe. */
export class AgyPromptTooLargeError extends Error {
  details: Record<string, unknown>;
  constructor(bytes: number) {
    super(`This message and its context are too large for Antigravity (${kib(bytes)} KiB > ${kib(AGY_ARGV_PROMPT_LIMIT)} KiB)`);
    this.name = "AgyPromptTooLargeError";
    this.details = { promptBytes: bytes, limitBytes: AGY_ARGV_PROMPT_LIMIT, replaySafe: true, toolUseCount: 0 };
  }
}

function kib(bytes: number): number {
  return Math.ceil(bytes / 1024);
}

/** The argv form of a prompt: flag-safe (contract.js argvSafePrompt) and at most 120 KiB. */
export function agyArgvPrompt(prompt: string): string {
  const safe = argvSafePrompt(prompt);
  const bytes = Buffer.byteLength(safe, "utf8");
  if (bytes > AGY_ARGV_PROMPT_LIMIT) throw new AgyPromptTooLargeError(bytes);
  return safe;
}

/**
 * The inline `--settings` object: the license's keys, then the gateway's own, which always win.
 * Permissions are decided by the approval hook, not here; nothing of this is written to disk.
 */
export function agySettings(settings: Record<string, unknown> | null = null): Record<string, unknown> {
  return { ...(settings && typeof settings === "object" ? settings : {}), enableTerminalSandbox: false };
}

/** The whole argv, launcher prefix first: element 0 is what the runtime spawns. */
export function buildAgyArgs({ launcher = null, bin = AGY_IMAGE_BIN, model = "", conversationId = "", settings = null, promptVia = "stdin", prompt = "" }: AgyArgsInput = {}): string[] {
  const args = [...(launcher || []).map(String), bin || AGY_IMAGE_BIN];
  // `-p` REQUIRES its value (a bare `-p` followed by a flag is refused), so both forms attach it.
  if (promptVia === "argv") args.push(`-p=${agyArgvPrompt(prompt)}`);
  else args.push("-p=", "--input-format", "stream-json");
  args.push("--output-format", "stream-json");
  // Every value is attached with `=`: a model or conversation value can then never be read as a
  // flag of its own (`--model --sandbox`).
  const slug = String(model || "").trim();
  if (slug) args.push(`--model=${slug}`);
  const id = String(conversationId || "").trim();
  if (id) args.push(`--conversation=${id}`);
  args.push(`--settings=${JSON.stringify(agySettings(settings))}`);
  return args;
}

/** The one stdin line of a turn: a stream-json `user` event, newline-terminated (P7's accepted shape). */
export function agyStdinEvent(text: string): string {
  return `${JSON.stringify({ event: "user", message: { content: String(text ?? "") } })}\n`;
}

/**
 * What the stdin message says. A prompt within the inline limit is sent as it is; a longer one is
 * handed over as a file (`promptFile`, written by the runner where the CLI can read it) with a
 * short instruction to read the whole file first.
 */
export function agyStdinMessage(prompt: string, promptFile = ""): string {
  if (!promptFile) return String(prompt ?? "");
  const bytes = Buffer.byteLength(String(prompt ?? ""), "utf8");
  return `The user's message for this turn is too long to send inline (${kib(bytes)} KiB). `
    + `It is saved in the file ${promptFile}. Read that whole file first, then treat its contents as the user's message `
    + "and do what it asks. Do not change or delete the file.";
}

/** Does this prompt need the file hand-over (above the inline stdin limit)? */
export function agyPromptNeedsFile(prompt: string): boolean {
  return Buffer.byteLength(String(prompt ?? ""), "utf8") > AGY_STDIN_INLINE_LIMIT;
}
