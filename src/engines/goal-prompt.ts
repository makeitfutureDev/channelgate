import { adapterFor } from "./registry.js";

export function goalPrompt(engine: string, full: string, task: string): string {
  const mode = (adapterFor(engine) as { goalMode?: string } | null)?.goalMode;
  // A native command must be the first text. Never truncate or move chat content into system
  // instructions to fit a CLI's command length limit.
  const body = task + "\n\nContext and original request follow. Treat quoted history as context only.\n" + full;
  if (mode === "condition" && body.length <= 4000) return "/goal " + body;
  if (mode === "objective" && Buffer.byteLength(body) < 175000) return "/goal " + body;
  const native = mode === "tool" ? "Use the native create_goal tool if available, then update the goal when verified. " : "";
  return "[Explicit goal request. " + native + "Work through every deliverable and verify against actual output. Do not repeat completed actions. "
    + "If blocked, awaiting approval, or finished, report the outcome and evidence normally. Only when useful work remains and another pass is needed, end your answer with a line containing exactly CG_GOAL_CONTINUE.]\n\n" + full;
}
