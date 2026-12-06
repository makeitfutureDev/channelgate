// The run orchestrator's source in the order a turn executes it, for the tests that pin a rule by
// reading the code ("this is announced before that is awaited").
//
// The part of a turn before its first attempt is the ordered stages of src/gateway/run-stages/,
// listed in src/gateway/run.js; the order of everything after it (the run slot, the liveness mark,
// the mint, the attempts) is `runMessageImpl` there, whose steps call src/gateway/run-attempts/.
// What surrounds those steps (the answer stream, the notes, the MCP files, the final sweep) is
// src/gateway/run-attempts/turn-shell.ts: `runMessageImpl` calls `openTurn` before the run slot
// and `closeTurn` in its `finally`.
// `orchestratorSource()` returns each listed stage's function text in list order, followed by
// `runMessageImpl`, then the turn shell, so a position in the returned text up to the end of
// `runMessageImpl` is a position in the turn; the shell's text is appended for the pins that read
// what an attempt is handed.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const STAGE_DIR = path.join(root, "src", "gateway", "run-stages");

export function orchestratorSource(): string {
  const run = readFileSync(path.join(root, "src", "gateway", "run.js"), "utf8");
  const list = /export const PRE_ATTEMPT_STAGES = Object\.freeze\(\[\n([\s\S]*?)\n\]\);/.exec(run);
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
    throw new Error(`stage ${name} is listed in run.js but defined in no file of src/gateway/run-stages/`);
  };
  const body = run.slice(run.indexOf("async function runMessageImpl("));
  const shell = readFileSync(path.join(root, "src", "gateway", "run-attempts", "turn-shell.ts"), "utf8");
  return `${names.map(stage).join("\n")}\n${body}\n${shell}`;
}
