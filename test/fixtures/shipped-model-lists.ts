// Import for its side effect, before anything lists models: the settings layer refreshes a
// license's model list from its provider before offering it, on every door, and the Codex list
// comes from the `codex` command on PATH. A test must not depend on whether the machine it runs
// on has one (or on what that account lists today), so the command is replaced with one that
// fails: discovery then leaves the shipped lists in place, which is what the tests assert on.
// (ensureTestEnv() in ../helpers.js now keeps Codex discovery out of EVERY test process; this
// stricter variant, which fails every invocation of these CLIs, stays for the files that
// were written against it.) Antigravity needs no stub: its catalog is static
// (src/engines/agy-models.ts) and its discovery never starts a process; `agy` is failed here too so
// a regression that shells out shows as an empty list, not as whatever this machine has installed.
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const bin = mkdtempSync(path.join(os.tmpdir(), "cg-shipped-models-"));
for (const command of ["codex", "claude", "qwen", "agy"]) {
  writeFileSync(path.join(bin, command), "#!/bin/sh\nexit 1\n");
  chmodSync(path.join(bin, command), 0o755);
}
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH || ""}`;
