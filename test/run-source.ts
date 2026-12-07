// The run orchestrator's source in the order a turn executes it, for the tests that pin a rule by
// reading the code ("this is announced before that is awaited").
//
// The part of a turn before its first attempt is the ordered stages of src/gateway/run-stages/,
// listed in src/gateway/run-stages/order.ts; the order of everything after it is `runMessageImpl`
// in src/gateway/run.ts, whose steps call src/gateway/run-attempts/. Its first step after opening the turn is
// src/gateway/run-attempts/prepare.ts `prepareOwnAttempt` (the run slot, the credential gate, the
// lease, the liveness mark, the runtime, the cooldown reroute, the mint); then the skill-swap handler
// is registered (src/gateway/run-attempts/skill-swap.ts `registerTurnSkillSwap`); then comes the
// turn's own attempt and the recovery after it fails, src/gateway/run-attempts/recovery.ts
// `runOwnAttempt`; then everything after its answer, src/gateway/run-attempts/after-answer.ts
// `finishOwnAnswer` (which resumes a parked skill swap through skill-swap.ts).
// What surrounds those steps (the answer stream, the notes, the MCP files, the final sweep) is
// src/gateway/run-attempts/turn-shell.ts: `runMessageImpl` calls `openTurn` before the run slot
// and `closeTurn` in its `finally`.
// `orchestratorSource()` returns each listed stage's function text in list order, followed by
// `runMessageImpl`, then prepare.ts, then skill-swap.ts, then recovery.ts, then after-answer.ts, then
// the turn shell. A position in the stages comes before any position after them; within prepare.ts
// and within after-answer.ts positions are in the turn's order; the shell's text is appended for the
// pins that read what an attempt is handed.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const STAGE_DIR = path.join(root, "src", "gateway", "run-stages");

export function orchestratorSource(): string {
  const run = readFileSync(path.join(root, "src", "gateway", "run.ts"), "utf8");
  const order = readFileSync(path.join(STAGE_DIR, "order.ts"), "utf8");
  const list = /export const PRE_ATTEMPT_STAGES: PreAttemptStageList = Object\.freeze<PreAttemptStageList>\(\[\n([\s\S]*?)\n\]\);/.exec(order);
  if (!list) throw new Error("PRE_ATTEMPT_STAGES moved: update test/run-source.ts");
  const names = list[1].split("\n").map((line) => /^\s*([A-Za-z]+),/.exec(line)?.[1]).filter((name): name is string => Boolean(name));
  const files = readdirSync(STAGE_DIR).filter((name) => name.endsWith(".ts")).map((name) => readFileSync(path.join(STAGE_DIR, name), "utf8"));
  const stage = (name: string) => {
    for (const file of files) {
      const at = file.indexOf(`export async function ${name}(`);
      if (at === -1) continue;
      const end = file.indexOf("\n}\n", at);
      return file.slice(at, end === -1 ? undefined : end + 3);
    }
    throw new Error(`stage ${name} is listed in run-stages/order.ts but defined in no file of src/gateway/run-stages/`);
  };
  const body = run.slice(run.indexOf("async function runMessageImpl("));
  const prepare = readFileSync(path.join(root, "src", "gateway", "run-attempts", "prepare.ts"), "utf8");
  const skillSwap = readFileSync(path.join(root, "src", "gateway", "run-attempts", "skill-swap.ts"), "utf8");
  const recovery = readFileSync(path.join(root, "src", "gateway", "run-attempts", "recovery.ts"), "utf8");
  const afterAnswer = readFileSync(path.join(root, "src", "gateway", "run-attempts", "after-answer.ts"), "utf8");
  const shell = readFileSync(path.join(root, "src", "gateway", "run-attempts", "turn-shell.ts"), "utf8");
  return `${names.map(stage).join("\n")}\n${body}\n${prepare}\n${skillSwap}\n${recovery}\n${afterAnswer}\n${shell}`;
}
